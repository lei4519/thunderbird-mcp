const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFileSync } = require('child_process');

const {
  advanceToNextCandidate,
  buildConnectionDiscoveryErrorMessage,
  compactToolResultJsonText,
  clearConnectionCache,
  discoverConnectionInfo,
  isValidAuthToken,
  readConnectionInfo,
  slimConnection,
} = require('./helpers/bridge.cjs');

function writeConnectionFile(filePath, fields) {
  // Thunderbird creates the connection directory owner-only.
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  fs.writeFileSync(filePath, JSON.stringify(slimConnection(fields)), { encoding: 'utf8', mode: 0o600 });
}

function makeTestOptions(root, overrides = {}) {
  const uid = typeof process.getuid === 'function' ? process.getuid() : 0;
  const homeDir = path.join(root, 'home');
  const tmpDir = path.join(root, 'tmp');
  const runtimeDir = path.join(root, 'runtime');

  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(tmpDir, { recursive: true });
  fs.mkdirSync(runtimeDir, { recursive: true });

  return {
    env: overrides.env || {},
    fsImpl: overrides.fsImpl || makeFsWithStatOverrides(new Map()),
    homeDir,
    osImpl: overrides.osImpl || {
      tmpdir: () => tmpDir,
      homedir: () => homeDir,
    },
    pathImpl: overrides.pathImpl || path,
    platform: overrides.platform || 'linux',
    procRoot: overrides.procRoot || path.join(root, 'proc'),
    processImpl: overrides.processImpl || {
      env: overrides.env || {},
      platform: overrides.platform || 'linux',
      kill: (pid, signal) => process.kill(pid, signal),
    },
    runtimeDir: Object.prototype.hasOwnProperty.call(overrides, 'runtimeDir')
      ? overrides.runtimeDir
      : runtimeDir,
    uid: Object.prototype.hasOwnProperty.call(overrides, 'uid') ? overrides.uid : uid,
    darwinFoldersRoot: overrides.darwinFoldersRoot || path.join(root, 'var', 'folders'),
  };
}

// Connection file path for a discovery layout; 'pin' also sets the override.
function prepareConnectionLayout(layout, options, root) {
  switch (layout) {
    case 'native': return path.join(root, 'tmp', 'thunderbird-mcp-slim', 'connection.json');
    case 'pin': {
      const file = path.join(root, 'pinned.json');
      options.env.THUNDERBIRD_MCP_CONNECTION_FILE = file;
      return file;
    }
    case 'snap':
      fs.mkdirSync(options.procRoot, { recursive: true });
      fs.mkdirSync(path.join(options.homeDir, 'snap', 'thunderbird'), { recursive: true });
      return path.join(options.homeDir, 'Downloads', 'thunderbird.tmp', 'thunderbird-mcp-slim', 'connection.json');
    case 'flatpak-runtime': return path.join(options.runtimeDir, 'app', 'org.mozilla.thunderbird', 'thunderbird-mcp-slim', 'connection.json');
    case 'flatpak-cache': return path.join(options.homeDir, '.var', 'app', 'net.thunderbird.Thunderbird', 'cache', 'tmp', 'thunderbird-mcp-slim', 'connection.json');
    case 'macOS': return path.join(options.darwinFoldersRoot, 'aa', 'bb', 'T', 'thunderbird-mcp-slim', 'connection.json');
  }
  throw new Error(`unknown layout: ${layout}`);
}

function makeFsWithStatOverrides(overrides) {
  const openedPaths = new Map();
  // Simulated POSIX discovery also runs on Windows, whose native fs lacks these
  // flags and reports synthetic modes. Emulate only those OS differences here.
  const absentFlags = (fs.constants.O_NOFOLLOW ? 0 : 0x20000000) |
    (fs.constants.O_NONBLOCK ? 0 : 0x40000000);
  return new Proxy({ ...fs }, {
    get(target, prop) {
      if (prop === 'constants') return {
        ...target.constants,
        O_NOFOLLOW: target.constants.O_NOFOLLOW || 0x20000000,
        O_NONBLOCK: target.constants.O_NONBLOCK || 0x40000000,
      };
      if (prop === 'openSync') {
        return (filePath, flags, ...args) => {
          const fd = target.openSync(filePath, flags & ~absentFlags, ...args);
          openedPaths.set(fd, filePath);
          return fd;
        };
      }
      if (prop === 'closeSync') {
        return fd => {
          openedPaths.delete(fd);
          return target.closeSync(fd);
        };
      }
      if (prop === 'statSync' || prop === 'fstatSync' || prop === 'lstatSync') {
        return (fileOrFd, ...args) => {
          const stat = target[prop](fileOrFd, ...args);
          const filePath = prop === 'fstatSync' ? openedPaths.get(fileOrFd) : fileOrFd;
          const override = {
            ...(process.platform === 'win32' ? { mode: stat.isDirectory() ? 0o700 : 0o600 } : {}),
            ...overrides.get(filePath),
          };
          return new Proxy(stat, {
            get(innerTarget, innerProp) {
              if (Object.prototype.hasOwnProperty.call(override, innerProp)) {
                return override[innerProp];
              }
              const value = innerTarget[innerProp];
              return typeof value === 'function' ? value.bind(innerTarget) : value;
            }
          });
        };
      }
      const value = target[prop];
      return typeof value === 'function' ? value.bind(target) : value;
    }
  });
}

describe('Auth token validation', () => {
  it('accepts 64 lowercase hex characters', () => {
    assert.equal(isValidAuthToken('a'.repeat(64)), true);
    assert.equal(isValidAuthToken('0123456789abcdef'.repeat(4)), true);
  });

  it('rejects non-generated token shapes', () => {
    assert.equal(isValidAuthToken(''), false);
    assert.equal(isValidAuthToken(' '.repeat(64)), false);
    assert.equal(isValidAuthToken('a'.repeat(63)), false);
    assert.equal(isValidAuthToken('a'.repeat(65)), false);
    assert.equal(isValidAuthToken('A'.repeat(64)), false);
    assert.equal(isValidAuthToken('g'.repeat(64)), false);
    assert.equal(isValidAuthToken(`${'a'.repeat(64)}\n`), false);
    assert.equal(isValidAuthToken(null), false);
  });
});

describe('Tool result serialization', () => {
  it('compacts JSON text content without mutating the original response', () => {
    const originalText = JSON.stringify([{ name: 'INBOX', unreadMessages: 3 }], null, 2);
    const response = {
      jsonrpc: '2.0',
      id: 2,
      result: {
        content: [{
          type: 'text',
          text: originalText,
        }],
      },
    };

    const compacted = compactToolResultJsonText(response);

    assert.notStrictEqual(compacted, response);
    assert.deepStrictEqual(
      JSON.parse(compacted.result.content[0].text),
      JSON.parse(originalText)
    );
    assert.equal(response.result.content[0].text, originalText);
    assert.equal(compacted.result.content[0].text.includes('\n'), false);
  });

  it('preserves image content blocks while compacting the leading JSON text', () => {
    const imageBlock = {
      type: 'image',
      data: 'iVBORw0KGgo=',
      mimeType: 'image/png',
    };
    const response = {
      jsonrpc: '2.0',
      id: 137,
      result: {
        content: [
          { type: 'text', text: JSON.stringify({ inlineImages: 1 }, null, 2) },
          imageBlock,
        ],
      },
    };

    const compacted = compactToolResultJsonText(response);

    assert.equal(compacted.result.content[0].text, '{"inlineImages":1}');
    assert.strictEqual(compacted.result.content[1], imageBlock);
    assert.strictEqual(response.result.content[1], imageBlock);
  });
});

describe('Bridge discovery', () => {
  let root;

  beforeEach(() => {
    clearConnectionCache();
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-mcp-slim-bridge-'));
  });

  afterEach(() => {
    clearConnectionCache();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('env var override takes priority', () => {
    const options = makeTestOptions(root, {
      env: { THUNDERBIRD_MCP_CONNECTION_FILE: path.join(root, 'env', 'connection.json') },
    });

    writeConnectionFile(path.join(root, 'tmp', 'thunderbird-mcp-slim', 'connection.json'), {
      port: 20001,
      token: '01'.repeat(32),
    });
    writeConnectionFile(options.env.THUNDERBIRD_MCP_CONNECTION_FILE, {
      port: 20002,
      token: '02'.repeat(32),
    });

    const connInfo = readConnectionInfo(options);
    assert.deepStrictEqual(connInfo, {
      extensionId: 'thunderbird-mcp-slim@lei4519.github.io',
      port: 20002,
      token: '02'.repeat(32),
      pid: process.pid,
    });
  });

  it('does not discover connection files for the full extension', () => {
    const options = makeTestOptions(root);
    writeConnectionFile(path.join(root, 'tmp', 'thunderbird-mcp', 'connection.json'), {
      port: 21000, token: 'a'.repeat(64),
    });
    assert.equal(readConnectionInfo(options), null);
  });

  for (const layout of ['native', 'pin', 'flatpak-runtime']) {
    it(`${layout} rejects missing or non-Slim extension IDs before caching`, () => {
      const options = makeTestOptions(root);
      const file = prepareConnectionLayout(layout, options, root);
      const slim = slimConnection({ port: 21000, token: 'a'.repeat(64) });
      for (const extensionId of [undefined, 'another@example.com', slim.extensionId.toUpperCase(), [slim.extensionId]]) {
        writeConnectionFile(file, { ...slim, extensionId });
        assert.equal(readConnectionInfo(options), null);
        assert.match(buildConnectionDiscoveryErrorMessage(), /extensionId/);
        assert.equal(advanceToNextCandidate(), null);
      }
    });
  }

  it('snap detection works from a mocked /proc tree', () => {
    const options = makeTestOptions(root, {
      platform: 'linux',
      procRoot: path.join(root, 'proc'),
    });

    fs.mkdirSync(path.join(options.homeDir, 'snap', 'thunderbird'), { recursive: true });
    fs.mkdirSync(path.join(options.procRoot, '4242'), { recursive: true });
    fs.writeFileSync(
      path.join(options.procRoot, '4242', 'cmdline'),
      'snap/thunderbird\0--some-flag',
      'utf8'
    );

    const snapTmpDir = path.join(root, 'snap-tmp');
    fs.writeFileSync(
      path.join(options.procRoot, '4242', 'environ'),
      `TMPDIR=${snapTmpDir}\0HOME=${options.homeDir}\0`,
      'utf8'
    );

    writeConnectionFile(path.join(snapTmpDir, 'thunderbird-mcp-slim', 'connection.json'), {
      port: 20003,
      token: '03'.repeat(32),
    });

    const exePath = path.join(options.procRoot, '4242', 'exe');
    options.fsImpl = { ...options.fsImpl, realpathSync: file => {
      assert.equal(file, exePath);
      return '/snap/thunderbird/123/usr/lib/thunderbird/thunderbird';
    } };
    const connInfo = readConnectionInfo(options);
    assert.equal(connInfo.port, 20003);
    assert.equal(connInfo.token, '03'.repeat(32));
  });

  it('ignores spoofed Snap argv[0] and TMPDIR unless exe belongs to Thunderbird Snap', () => {
    const options = makeTestOptions(root);
    const procDir = path.join(options.procRoot, '4242');
    const decoyTmpDir = path.join(root, 'decoy-tmp');
    fs.mkdirSync(path.join(options.homeDir, 'snap', 'thunderbird'), { recursive: true });
    fs.mkdirSync(procDir, { recursive: true });
    fs.writeFileSync(path.join(procDir, 'cmdline'), 'thunderbird\0');
    fs.writeFileSync(path.join(procDir, 'environ'), `TMPDIR=${decoyTmpDir}\0`);
    writeConnectionFile(path.join(decoyTmpDir, 'thunderbird-mcp-slim', 'connection.json'), { port: 29999, token: '04'.repeat(32) });
    for (const executable of ['/app/bin/thunderbird', '/usr/bin/thunderbird', '/snap/thunderbird-evil/123/thunderbird']) {
      let environmentReads = 0;
      const result = discoverConnectionInfo({ ...options, fsImpl: {
        ...options.fsImpl,
        realpathSync(file) { assert.equal(file, path.join(procDir, 'exe')); return executable; },
        readFileSync(file, ...args) {
          if (file === path.join(procDir, 'environ')) environmentReads++;
          return fs.readFileSync(file, ...args);
        },
      } });
      assert.equal(result.candidates.length, 0, executable);
      assert.equal(environmentReads, 0, executable);
    }
  });

  it('snap detection ignores decoy processes with thunderbird only as a file arg', () => {
    const options = makeTestOptions(root, {
      platform: 'linux',
      procRoot: path.join(root, 'proc'),
    });

    fs.mkdirSync(path.join(options.homeDir, 'snap', 'thunderbird'), { recursive: true });

    // Decoy: a text editor opened on "thunderbird.txt". argv[0] is /usr/bin/vim,
    // argv[1] contains 'thunderbird' as a substring. Must NOT be picked up.
    const decoyPid = '9999';
    fs.mkdirSync(path.join(options.procRoot, decoyPid), { recursive: true });
    fs.writeFileSync(
      path.join(options.procRoot, decoyPid, 'cmdline'),
      '/usr/bin/vim\0/home/user/thunderbird.txt\0',
      'utf8'
    );
    const decoyTmpDir = path.join(root, 'decoy-tmp');
    fs.writeFileSync(
      path.join(options.procRoot, decoyPid, 'environ'),
      `TMPDIR=${decoyTmpDir}\0`,
      'utf8'
    );
    // If the decoy was picked up, the bridge would read this file and succeed.
    writeConnectionFile(path.join(decoyTmpDir, 'thunderbird-mcp-slim', 'connection.json'), {
      port: 29999,
      token: '04'.repeat(32),
    });

    const connInfo = readConnectionInfo(options);
    // No real Thunderbird process in our mocked /proc -> discovery returns null.
    // Critically, the decoy's TMPDIR file is NOT selected.
    assert.equal(connInfo, null);
  });

  it('flatpak scan finds a runtime connection file', () => {
    const options = makeTestOptions(root, {
      platform: 'linux',
      runtimeDir: path.join(root, 'runtime'),
    });

    const flatpakConnFile = path.join(
      options.runtimeDir,
      'app',
      'eu.betterbird.Betterbird',
      'thunderbird-mcp-slim',
      'connection.json'
    );
    writeConnectionFile(flatpakConnFile, {
      port: 20004,
      token: '05'.repeat(32),
    });

    const connInfo = readConnectionInfo(options);
    assert.equal(connInfo.port, 20004);
    assert.equal(connInfo.token, '05'.repeat(32));
  });

  it('flatpak scan finds a connection file under ~/.var/app/*/cache/tmp', () => {
    const options = makeTestOptions(root, { platform: 'linux' });

    const flatpakConnFile = path.join(
      options.homeDir,
      '.var',
      'app',
      'net.thunderbird.Thunderbird',
      'cache',
      'tmp',
      'thunderbird-mcp-slim',
      'connection.json'
    );
    writeConnectionFile(flatpakConnFile, {
      port: 20005,
      token: '06'.repeat(32),
    });

    const connInfo = readConnectionInfo(options);
    assert.equal(connInfo.port, 20005);
    assert.equal(connInfo.token, '06'.repeat(32));
  });

  it('macOS scan finds current uid files and ignores other owners', () => {
    // Pin a synthetic uid rather than process.getuid(). On Windows the real
    // fs.statSync reports uid=0 for every file regardless of the caller, so we
    // can't rely on stat.uid matching process.getuid() — both files are stat-
    // overridden below so the uid-filter logic is exercised on any platform.
    const currentUid = 1000;
    const darwinRoot = path.join(root, 'var', 'folders');
    const options = makeTestOptions(root, {
      platform: 'darwin',
      darwinFoldersRoot: darwinRoot,
      uid: currentUid,
    });

    const ownedConnFile = path.join(darwinRoot, 'aa', 'bb', 'T', 'thunderbird-mcp-slim', 'connection.json');
    const foreignConnFile = path.join(darwinRoot, 'cc', 'dd', 'T', 'thunderbird-mcp-slim', 'connection.json');

    writeConnectionFile(ownedConnFile, {
      port: 20005,
      token: '07'.repeat(32),
    });
    writeConnectionFile(foreignConnFile, {
      port: 20006,
      token: '08'.repeat(32),
    });

    const statOverrides = new Map();
    // Force both stat results: the owned file to the caller's uid and the
    // foreign one to a different uid, so the filter is tested independent of
    // what the host's real fs.statSync returns.
    statOverrides.set(ownedConnFile, { uid: currentUid });
    statOverrides.set(foreignConnFile, { uid: currentUid + 1 });
    statOverrides.set(path.dirname(ownedConnFile), { uid: currentUid });
    statOverrides.set(path.dirname(foreignConnFile), { uid: currentUid });

    const connInfo = readConnectionInfo({
      ...options,
      fsImpl: makeFsWithStatOverrides(statOverrides),
    });

    assert.equal(connInfo.port, 20005);
    assert.equal(connInfo.token, '07'.repeat(32));
  });

  it('re-resolves candidates on the next cache miss after a startup race', () => {
    const options = makeTestOptions(root, {
      platform: 'linux',
      runtimeDir: path.join(root, 'runtime'),
    });

    assert.equal(readConnectionInfo(options), null);

    const delayedConnFile = path.join(
      options.runtimeDir,
      'app',
      'org.mozilla.thunderbird',
      'thunderbird-mcp-slim',
      'connection.json'
    );
    writeConnectionFile(delayedConnFile, {
      port: 20007,
      token: '09'.repeat(32),
    });

    const connInfo = readConnectionInfo(options);
    assert.equal(connInfo.port, 20007);
    assert.equal(connInfo.token, '09'.repeat(32));
  });

  it('reports useful discovery failures', () => {
    const options = makeTestOptions(root, {
      env: { THUNDERBIRD_MCP_CONNECTION_FILE: path.join(root, 'missing', 'connection.json') },
      platform: 'linux',
    });

    assert.equal(readConnectionInfo(options), null);
    assert.match(buildConnectionDiscoveryErrorMessage(), /THUNDERBIRD_MCP_CONNECTION_FILE/);
    assert.match(buildConnectionDiscoveryErrorMessage(), /file not found/);
    assert.match(buildConnectionDiscoveryErrorMessage(), /Thunderbird MCP Slim is enabled/);
  });

  it('discoverConnectionInfo collects every valid candidate, not just the winner', () => {
    const options = makeTestOptions(root, {
      platform: 'linux',
      runtimeDir: path.join(root, 'runtime'),
    });

    // Native /tmp file (first group, winner)
    writeConnectionFile(path.join(root, 'tmp', 'thunderbird-mcp-slim', 'connection.json'), {
      port: 20100,
      token: '0a'.repeat(32),
    });

    // Flatpak runtime file (later group, also valid)
    writeConnectionFile(
      path.join(options.runtimeDir, 'app', 'org.mozilla.thunderbird', 'thunderbird-mcp-slim', 'connection.json'),
      { port: 20101, token: '0b'.repeat(32) }
    );

    const result = discoverConnectionInfo(options);
    assert.ok(result.candidates.length >= 2, `expected >=2 candidates, got ${result.candidates.length}`);
    assert.equal(result.candidates[0].data.token, '0a'.repeat(32));
    assert.ok(result.candidates.some(c => c.data.token === '0b'.repeat(32)));
  });

  it('advanceToNextCandidate walks the cached list, then returns null when exhausted', () => {
    const options = makeTestOptions(root, {
      platform: 'linux',
      runtimeDir: path.join(root, 'runtime'),
    });

    writeConnectionFile(path.join(root, 'tmp', 'thunderbird-mcp-slim', 'connection.json'), {
      port: 20200,
      token: '0c'.repeat(32),
    });
    writeConnectionFile(
      path.join(options.runtimeDir, 'app', 'org.mozilla.thunderbird', 'thunderbird-mcp-slim', 'connection.json'),
      { port: 20201, token: '0d'.repeat(32) }
    );

    const first = readConnectionInfo(options);
    assert.equal(first.token, '0c'.repeat(32));

    const second = advanceToNextCandidate();
    assert.ok(second, 'should advance to a second candidate');
    assert.equal(second.token, '0d'.repeat(32));

    const third = advanceToNextCandidate();
    assert.equal(third, null, 'should return null after the last candidate');
  });

  it('advanceToNextCandidate returns null when no cache exists', () => {
    clearConnectionCache();
    assert.equal(advanceToNextCandidate(), null);
  });

  it('hard-pinned env override does not collect autodiscovery candidates as fallbacks', () => {
    const options = makeTestOptions(root, {
      platform: 'linux',
      runtimeDir: path.join(root, 'runtime'),
      env: { THUNDERBIRD_MCP_CONNECTION_FILE: path.join(root, '0e'.repeat(32), 'connection.json') },
    });

    writeConnectionFile(options.env.THUNDERBIRD_MCP_CONNECTION_FILE, {
      port: 20300,
      token: '0e'.repeat(32),
    });
    writeConnectionFile(path.join(root, 'tmp', 'thunderbird-mcp-slim', 'connection.json'), {
      port: 20301,
      token: '0f'.repeat(32),
    });

    const result = discoverConnectionInfo(options);
    assert.equal(result.candidates.length, 1);
    assert.equal(result.candidates[0].data.token, '0e'.repeat(32));
  });
  for (const layout of ['native', 'pin', 'snap', 'flatpak-runtime', 'flatpak-cache', 'macOS']) {
    for (const [name, override, reason] of [
      ['foreign owner', { uid: 1235 }, /not owned by the current user/],
      ['group-readable', { mode: 0o640 }, /owner-only/],
      ['world-writable', { mode: 0o602 }, /owner-only/],
      ['valid owner-only', {}, /^ok$/],
    ]) {
      it(`${layout} validates ${name} on the opened descriptor`, () => {
        const options = makeTestOptions(root, { platform: layout === 'macOS' ? 'darwin' : 'linux', uid: 1234 });
        const file = prepareConnectionLayout(layout, options, root);
        writeConnectionFile(file, { port: 21000, token: 'a'.repeat(64) });
        options.fsImpl = makeFsWithStatOverrides(new Map([
          [file, { uid: 1234, mode: 0o600, ...override }],
          [path.dirname(file), { uid: 1234 }],
        ]));
        const before = fs.readFileSync(file);
        const result = discoverConnectionInfo(options);
        assert.equal(result.candidates.length, name === 'valid owner-only' ? 1 : 0);
        assert.match(result.attempts.find(attempt => attempt.path === file).reason, reason);
        assert.deepEqual(fs.readFileSync(file), before, 'rejected files must remain untouched');
      });
    }
  }

  it('Windows skips synthetic uid/mode while still validating file type and size', () => {
    const file = path.join(root, 'pinned.json');
    writeConnectionFile(file, { port: 21000, token: 'a'.repeat(64) });
    const options = makeTestOptions(root, { platform: 'win32', uid: null, env: { THUNDERBIRD_MCP_CONNECTION_FILE: file } });
    for (const [override, accepted] of [
      [{ uid: 9999, mode: 0o777 }, true],
      [{ isFile: () => false }, false],
      [{ size: 4097 }, false],
    ]) {
      options.fsImpl = makeFsWithStatOverrides(new Map([[file, override]]));
      assert.equal(discoverConnectionInfo(options).candidates.length, accepted ? 1 : 0);
    }
  });

  for (const kind of ['directory', 'oversized', 'symlink', 'FIFO']) {
    it(`rejects a ${kind} connection pin without falling back`, (t) => {
      const file = path.join(root, 'pinned.json');
      const options = makeTestOptions(root, { env: { THUNDERBIRD_MCP_CONNECTION_FILE: file } });
      writeConnectionFile(path.join(root, 'tmp', 'thunderbird-mcp-slim', 'connection.json'), { port: 21000, token: 'a'.repeat(64) });
      if (kind === 'directory') fs.mkdirSync(file);
      if (kind === 'oversized') fs.writeFileSync(file, ' '.repeat(4097), { mode: 0o600 });
      if (kind === 'FIFO') {
        if (process.platform === 'win32') return t.skip('POSIX FIFO');
        execFileSync('mkfifo', [file]);
      }
      if (kind === 'symlink') {
        if (process.platform === 'win32') return t.skip('POSIX O_NOFOLLOW');
        try { fs.symlinkSync(path.join(root, 'tmp', 'thunderbird-mcp-slim', 'connection.json'), file, 'file'); }
        catch (error) {
          if (error.code === 'EPERM' || error.code === 'EACCES') return t.skip('symlinks unavailable');
          throw error;
        }
      }
      const result = discoverConnectionInfo(options);
      assert.equal(result.candidates.length, 0);
      assert.equal(result.attempts.length, 1);
      assert.notEqual(result.attempts[0].reason, 'ok');
    });
  }

  it('rejects invalid connection data before caching, even for explicit pins', () => {
    const file = path.join(root, 'pinned.json');
    const options = makeTestOptions(root, { env: { THUNDERBIRD_MCP_CONNECTION_FILE: file } });
    const valid = slimConnection({ port: 21000, token: 'a'.repeat(64) });
    for (const data of [
      null, [], {}, { ...valid, token: 'invalid' }, { ...valid, port: '21000' },
      { ...valid, port: 65536 }, { ...valid, port: 1.5 },
    ]) {
      fs.writeFileSync(file, JSON.stringify(data), { mode: 0o600 });
      assert.equal(readConnectionInfo(options), null);
      assert.equal(advanceToNextCandidate(), null);
    }
    writeConnectionFile(file, { port: 21000, token: 'a'.repeat(64) });
    assert.equal(readConnectionInfo(options).port, 21000);
  });

  for (const appId of ['org.mozilla.Thunderbird', 'org.mozilla.thunderbird', 'org.mozilla.thunderbird_esr', 'net.thunderbird.Thunderbird', 'eu.betterbird.Betterbird', 'org.example.Unrelated', 'org.mozilla.Thunderbird.attacker']) {
    for (const layout of ['runtime', 'cache']) {
      it(`Flatpak ${layout} ${appId} uses the exact application allow-list`, () => {
        const options = makeTestOptions(root, { runtimeDir: layout === 'cache' ? null : path.join(root, 'runtime') });
        const file = layout === 'runtime'
          ? path.join(options.runtimeDir, 'app', appId, 'thunderbird-mcp-slim', 'connection.json')
          : path.join(options.homeDir, '.var', 'app', appId, 'cache', 'tmp', 'thunderbird-mcp-slim', 'connection.json');
        writeConnectionFile(file, { port: 21000, token: 'a'.repeat(64) });
        const result = discoverConnectionInfo(options);
        const allowed = !['org.example.Unrelated', 'org.mozilla.Thunderbird.attacker'].includes(appId);
        assert.equal(result.candidates.length, allowed ? 1 : 0);
        if (!allowed) assert.ok(result.attempts.some(attempt => attempt.reason === 'application ID not allowed'));
      });
    }
  }

  it('does not reopen a candidate replaced after fstat', () => {
    const file = path.join(root, 'pinned.json');
    writeConnectionFile(file, { port: 21000, token: 'a'.repeat(64) });
    const baseFs = makeFsWithStatOverrides(new Map());
    const fsImpl = new Proxy(baseFs, { get(target, prop) {
      if (prop === 'fstatSync') return fd => {
        const stat = target.fstatSync(fd);
        fs.renameSync(file, path.join(root, 'original.json'));
        writeConnectionFile(file, { port: 21001, token: 'b'.repeat(64) });
        return stat;
      };
      return target[prop];
    }});
    const result = discoverConnectionInfo(makeTestOptions(root, { fsImpl, env: { THUNDERBIRD_MCP_CONNECTION_FILE: file } }));
    assert.equal(result.candidates[0].data.port, 21000);
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).port, 21001);
  });

  it('reads only the opened fd and closes it on success and all validation/read failures', { skip: process.platform === 'win32' }, () => {
    const file = path.join(root, 'pinned.json');
    writeConnectionFile(file, { port: 21000, token: 'a'.repeat(64) });
    for (const failure of [null, 'fstat', 'read', 'owner', 'size', 'json', 'growth']) {
      let opened;
      let opens = 0;
      let closed = 0;
      let reads = 0;
      const fsImpl = new Proxy(fs, { get(target, prop) {
        if (prop === 'openSync') return (filename, flags) => {
          assert.equal(filename, file);
          opens++;
          assert.ok(flags & fs.constants.O_NOFOLLOW);
          assert.ok(flags & fs.constants.O_NONBLOCK);
          opened = target.openSync(filename, flags);
          return opened;
        };
        if (prop === 'fstatSync') return fd => {
          assert.equal(fd, opened);
          if (failure === 'fstat') throw new Error('fstat failed');
          const stat = target.fstatSync(fd);
          if (failure === 'owner') stat.uid += 1;
          if (failure === 'size') stat.size = 5000;
          return stat;
        };
        if (prop === 'readFileSync') return () => assert.fail('path reopened');
        if (prop === 'readSync') return (fd, buffer, offset, length, position) => {
          reads++;
          assert.equal(fd, opened);
          if (failure === 'read') throw new Error('read failed');
          if (failure === 'growth') { buffer.fill(32, offset, offset + length); return length; }
          if (failure === 'json') { if (reads > 1) return 0; buffer[offset] = 123; return 1; }
          return target.readSync(fd, buffer, offset, length, position);
        };
        if (prop === 'closeSync') return fd => { assert.equal(fd, opened); closed++; target.closeSync(fd); };
        return target[prop];
      }});
      const result = discoverConnectionInfo(makeTestOptions(root, { fsImpl, env: { THUNDERBIRD_MCP_CONNECTION_FILE: file } }));
      assert.equal(result.candidates.length, failure ? 0 : 1, failure);
      assert.equal(opens, 1, failure);
      assert.equal(closed, 1, failure);
      if (failure === 'owner' || failure === 'size' || failure === 'fstat') assert.equal(reads, 0);
    }
  });

  const killWith = code => () => { throw Object.assign(new Error(code), { code }); };

  for (const layout of ['native', 'snap', 'macOS', 'pin', 'flatpak-runtime', 'flatpak-cache']) {
    const checked = ['native', 'snap', 'macOS'].includes(layout);
    it(`${layout} ${checked ? 'skips' : 'keeps'} a connection file whose process has exited`, () => {
      const options = makeTestOptions(root, { platform: layout === 'macOS' ? 'darwin' : 'linux' });
      const file = prepareConnectionLayout(layout, options, root);
      writeConnectionFile(file, { port: 21000, token: 'a'.repeat(64), pid: 4242 });
      options.processImpl.kill = killWith('ESRCH');
      const result = discoverConnectionInfo(options);
      assert.equal(result.candidates.length, checked ? 0 : 1);
      if (checked) assert.match(result.attempts.find(attempt => attempt.path === file).reason, /process is not running/);
    });
  }

  it('skips a discovered connection file whose process belongs to another user', () => {
    const options = makeTestOptions(root);
    const file = prepareConnectionLayout('native', options, root);
    writeConnectionFile(file, { port: 21000, token: 'a'.repeat(64), pid: 4242 });
    options.processImpl.kill = killWith('EPERM');
    const result = discoverConnectionInfo(options);
    assert.equal(result.candidates.length, 0);
    assert.match(result.attempts.find(attempt => attempt.path === file).reason, /belongs to another user/);
  });

  it('skips a discovered connection file without a valid process id', () => {
    const options = makeTestOptions(root);
    const file = prepareConnectionLayout('native', options, root);
    for (const pid of ['missing', null, '4242', 0, -1, 1.5, 2 ** 53]) {
      writeConnectionFile(file, { port: 21000, token: 'a'.repeat(64), pid: pid === 'missing' ? undefined : pid });
      const result = discoverConnectionInfo(options);
      assert.equal(result.candidates.length, 0, String(pid));
      assert.match(result.attempts.find(attempt => attempt.path === file).reason, /no valid Thunderbird process id/);
    }
  });

  for (const [name, executable, procUid, reason] of [
    ['Thunderbird', '/usr/lib/thunderbird/thunderbird', 1234, null],
    ['thunderbird-bin', '/opt/thunderbird/thunderbird-bin', 1234, null],
    ['Betterbird', '/opt/betterbird/betterbird', 1234, null],
    ['betterbird-bin', '/opt/betterbird/betterbird-bin', 1234, null],
    ['an updated Thunderbird binary', '/usr/lib/thunderbird/thunderbird (deleted)', 1234, null],
    ['Snap Thunderbird', '/snap/thunderbird/123/usr/lib/thunderbird/thunderbird', 1234, null],
    ['another program', '/usr/bin/python3', 1234, /process is not Thunderbird/],
    ['a lookalike name', '/usr/bin/thunderbird-helper', 1234, /process is not Thunderbird/],
    ['another user', '/usr/lib/thunderbird/thunderbird', 1235, /belongs to another user/],
    ['an unverifiable executable', null, 1234, /executable cannot be verified/],
  ]) {
    it(`Linux process details ${reason ? 'skip' : 'accept'} ${name}`, () => {
      const options = makeTestOptions(root, { uid: 1234 });
      const file = prepareConnectionLayout('native', options, root);
      writeConnectionFile(file, { port: 21000, token: 'a'.repeat(64), pid: 4242 });
      const procDir = path.join(options.procRoot, '4242');
      fs.mkdirSync(procDir, { recursive: true });
      const statFs = makeFsWithStatOverrides(new Map([
        [file, { uid: 1234 }], [path.dirname(file), { uid: 1234 }], [procDir, { uid: procUid }],
      ]));
      options.processImpl.kill = () => true;
      options.fsImpl = { ...statFs, readlinkSync(linkPath) {
        assert.equal(linkPath, path.join(procDir, 'exe'));
        if (!executable) throw Object.assign(new Error('denied'), { code: 'EACCES' });
        return executable;
      } };
      const result = discoverConnectionInfo(options);
      assert.equal(result.candidates.length, reason ? 0 : 1);
      if (reason) assert.match(result.attempts.find(attempt => attempt.path === file).reason, reason);
    });
  }

  for (const [name, reason] of [
    ['symlinked', /not a real directory/],
    ['group-accessible', /owner-only \(0700\)/],
    ['foreign-owned', /not owned by the current user/],
  ]) {
    it(`skips a discovered connection file in a ${name} directory but keeps the pin`, { skip: process.platform === 'win32' }, () => {
      const options = makeTestOptions(root, { uid: 1234 });
      const file = prepareConnectionLayout('native', options, root);
      const dir = path.dirname(file);
      const overrides = new Map([[file, { uid: 1234 }], [dir, { uid: name === 'foreign-owned' ? 1235 : 1234 }]]);
      if (name === 'symlinked') {
        const elsewhere = path.join(root, 'elsewhere');
        writeConnectionFile(path.join(elsewhere, 'connection.json'), { port: 21000, token: 'a'.repeat(64) });
        fs.symlinkSync(elsewhere, dir, 'dir');
        overrides.set(path.join(elsewhere, 'connection.json'), { uid: 1234 });
      } else {
        writeConnectionFile(file, { port: 21000, token: 'a'.repeat(64) });
        if (name === 'group-accessible') fs.chmodSync(dir, 0o750);
      }
      options.fsImpl = makeFsWithStatOverrides(overrides);
      const result = discoverConnectionInfo(options);
      assert.equal(result.candidates.length, 0);
      assert.match(result.attempts.find(attempt => attempt.path === file).reason, reason);
      options.env.THUNDERBIRD_MCP_CONNECTION_FILE = file;
      assert.equal(discoverConnectionInfo(options).candidates.length, 1);
    });
  }

  describe('PID-namespaced Thunderbird (e.g. Firejail)', () => {
    const hostPid = '5151';
    const thunderbird = '/usr/lib/thunderbird/thunderbird';

    // The file records pid 2 (the sandbox-internal pid); the host pid differs.
    function runNamespaced({ nsPid = `${hostPid}\t2`, uidLine = '1234\t1234\t1234\t1234', executable = thunderbird } = {}) {
      const options = makeTestOptions(root, { uid: 1234 });
      const file = prepareConnectionLayout('native', options, root);
      writeConnectionFile(file, { port: 21000, token: 'a'.repeat(64), pid: 2 });
      const procDir = path.join(options.procRoot, hostPid);
      fs.mkdirSync(procDir, { recursive: true });
      fs.writeFileSync(path.join(procDir, 'status'), `Name:\tthunderbird\nUid:\t${uidLine}\nNSpid:\t${nsPid}\n`);
      const statFs = makeFsWithStatOverrides(new Map([[file, { uid: 1234 }], [path.dirname(file), { uid: 1234 }]]));
      options.processImpl.kill = killWith('ESRCH');
      options.fsImpl = { ...statFs, readlinkSync(linkPath) {
        assert.equal(linkPath, path.join(procDir, 'exe'));
        return executable;
      } };
      const result = discoverConnectionInfo(options);
      return { result, file };
    }

    it('accepts a file whose pid belongs to a namespaced Thunderbird of the current user', () => {
      for (const executable of [thunderbird, thunderbird + ' (deleted)']) {
        assert.equal(runNamespaced({ executable }).result.candidates.length, 1, executable);
      }
      assert.equal(runNamespaced({ nsPid: `${hostPid}\t77\t2` }).result.candidates.length, 1);
    });

    for (const [name, override] of [
      ['another user', { uidLine: '1235\t1235\t1235\t1235' }],
      ['a mixed-uid process', { uidLine: '1234\t0\t1234\t1234' }],
      ['another program', { executable: '/usr/bin/python3' }],
      ['a process that is not namespaced', { nsPid: '2' }],
      ['a different namespaced pid', { nsPid: `${hostPid}\t3` }],
    ]) {
      it(`keeps skipping a stale file when the namespaced match is ${name}`, () => {
        const { result, file } = runNamespaced(override);
        assert.equal(result.candidates.length, 0);
        assert.match(result.attempts.find(attempt => attempt.path === file).reason, /process is not running/);
      });
    }

    it('points sandboxed users at the explicit connection file override', () => {
      runNamespaced({ executable: '/usr/bin/python3' });
      readConnectionInfo(makeTestOptions(root, { env: { THUNDERBIRD_MCP_CONNECTION_FILE: path.join(root, 'missing.json') } }));
      assert.match(buildConnectionDiscoveryErrorMessage(), /sandbox, set THUNDERBIRD_MCP_CONNECTION_FILE/);
    });
  });

  describe('Windows connection file confinement', () => {
    const shortTemp = 'C:\\Users\\ALICE~1\\AppData\\Local\\Temp';
    const candidate = shortTemp + '\\thunderbird-mcp-slim\\connection.json';
    const expandShortNames = filePath => filePath.replace(/^C:\\Users\\ALICE~1(?=\\|$)/i, 'C:\\Users\\alice');
    const content = Buffer.from(JSON.stringify(slimConnection({ port: 21000, token: 'a'.repeat(64), pid: 4242 })));

    // In-memory win32 filesystem; `resolve` stands in for the native resolver.
    function makeWindowsDiscoveryOptions(resolve, { statIno = 7, statDev = 1, identityDev = 1, env = {} } = {}) {
      const opened = [];
      const stated = [];
      const closed = [];
      const firstFd = 3;
      let position = 0;
      const realpathSync = () => assert.fail('the native resolver must be used');
      realpathSync.native = resolve;
      const fileStat = (ino, dev) => ({ isFile: () => true, size: content.length, dev, ino, uid: 0, mode: 0o666 });
      const options = makeTestOptions(root, {
        platform: 'win32',
        uid: null,
        env,
        pathImpl: path.win32,
        osImpl: { tmpdir: () => shortTemp, homedir: () => 'C:\\Users\\alice' },
        processImpl: { env, platform: 'win32', kill: () => true },
        fsImpl: {
          constants: fs.constants,
          realpathSync,
          openSync(filePath) {
            const fd = firstFd + opened.length;
            opened.push(filePath);
            return fd;
          },
          fstatSync(fd) { stated.push(fd); return fileStat(7, fd === firstFd ? 1 : identityDev); },
          statSync: () => fileStat(statIno, statDev),
          readSync(fd, buffer, offset) {
            assert.equal(fd, firstFd);
            const count = content.copy(buffer, offset, position);
            position += count;
            return count;
          },
          closeSync(fd) { closed.push(fd); },
        },
      });
      return { options, opened, stated, closed, firstFd };
    }

    function reasonFor(result) {
      return result.attempts.find(attempt => attempt.path === candidate).reason;
    }

    it('accepts a file inside the real temp directory, comparing case-insensitively', () => {
      for (const resolve of [expandShortNames, filePath => expandShortNames(filePath).toUpperCase()]) {
        const { options, opened } = makeWindowsDiscoveryOptions(resolve);
        assert.equal(discoverConnectionInfo(options).candidates.length, 1);
        assert.deepEqual(opened, [candidate]);
      }
    });

    for (const outside of [
      'C:\\Users\\Public\\thunderbird-mcp-slim\\connection.json',
      'C:\\Users\\alice\\AppData\\Local\\Temp2\\thunderbird-mcp-slim\\connection.json',
      'C:\\Users\\alice\\AppData\\Local\\Temp',
    ]) {
      it(`refuses a candidate resolving to ${outside} before opening it`, () => {
        const { options, opened } = makeWindowsDiscoveryOptions(
          filePath => filePath === candidate ? outside : expandShortNames(filePath));
        const result = discoverConnectionInfo(options);
        assert.equal(result.candidates.length, 0);
        assert.match(reasonFor(result), /outside the current user's temp directory/);
        assert.deepEqual(opened, []);
      });
    }

    it('refuses a file that resolves elsewhere once opened', () => {
      let candidateResolutions = 0;
      const { options, opened } = makeWindowsDiscoveryOptions(filePath => {
        if (filePath !== candidate) return expandShortNames(filePath);
        return ++candidateResolutions === 1 ? expandShortNames(filePath) : 'D:\\elsewhere\\connection.json';
      });
      const result = discoverConnectionInfo(options);
      assert.equal(result.candidates.length, 0);
      assert.match(reasonFor(result), /outside the current user's temp directory/);
      assert.equal(opened.length, 1);
    });

    it('refuses an opened file that is not the confined file', () => {
      const { options } = makeWindowsDiscoveryOptions(expandShortNames, { statIno: 8 });
      const result = discoverConnectionInfo(options);
      assert.equal(result.candidates.length, 0);
      assert.match(reasonFor(result), /changed while being opened/);
    });

    for (const { label, accepted = false, ...overrides } of [
      { label: 'accepts matching descriptor identities', accepted: true },
      { label: 'refuses a different descriptor volume with the same inode', identityDev: 2 },
      { label: 'refuses an identity descriptor without a volume ID', identityDev: 0 },
      { label: 'refuses a different path inode even when the descriptor identities match', statIno: 8 },
    ]) {
      it(`${label} when Windows path stat reports dev 0`, () => {
        const { options, opened, stated, closed, firstFd } = makeWindowsDiscoveryOptions(expandShortNames, { statDev: 0, ...overrides });
        const result = discoverConnectionInfo(options);
        assert.equal(result.candidates.length, accepted ? 1 : 0);
        if (!accepted) assert.match(reasonFor(result), /changed while being opened/);
        const identityFd = firstFd + 1;
        assert.deepEqual(opened, [candidate, expandShortNames(candidate)]);
        assert.deepEqual(stated, [firstFd, identityFd]);
        assert.deepEqual(closed, [identityFd, firstFd]);
      });
    }

    for (const [code, reason] of [['ESRCH', /process is not running/], ['EPERM', /belongs to another user/]]) {
      it(`skips a confined file whose process check fails with ${code}`, () => {
        const { options } = makeWindowsDiscoveryOptions(expandShortNames);
        options.processImpl.kill = killWith(code);
        const result = discoverConnectionInfo(options);
        assert.equal(result.candidates.length, 0);
        assert.match(reasonFor(result), reason);
      });
    }

    it('keeps honoring an explicit connection file override outside the temp directory', () => {
      const pinned = 'D:\\config\\connection.json';
      const { options, opened } = makeWindowsDiscoveryOptions(
        () => assert.fail('an explicit override is not confined'),
        { env: { THUNDERBIRD_MCP_CONNECTION_FILE: pinned } });
      assert.equal(discoverConnectionInfo(options).candidates.length, 1);
      assert.deepEqual(opened, [pinned]);
    });
  });
});
