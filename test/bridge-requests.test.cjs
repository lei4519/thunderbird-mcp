'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter, once } = require('node:events');
const { execFile, execFileSync } = require('node:child_process');
const { promisify } = require('node:util');
const fs = require('node:fs');
const { Agent, createServer } = require('node:http');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { slimConnection } = require('./helpers/bridge.cjs');

const bridgePath = path.resolve(__dirname, '../mcp-bridge.cjs');
const source = fs.readFileSync(bridgePath, 'utf8');

function snippet(name) {
  const start = source.indexOf(`// BEGIN ${name}`);
  const end = source.indexOf(`// END ${name}`, start);
  assert.ok(start >= 0 && end > start, `${name} markers missing`);
  return source.slice(start, end);
}

function loadRequests({ candidates = 1 } = {}) {
  const requests = [];
  let candidateIndex = 0;
  const runtime = {
    Buffer,
    setTimeout,
    cachedCandidateList: Array.from({ length: candidates }, (_, index) => ({
      data: slimConnection({ port: 21000 + index, token: 'a'.repeat(64) }),
    })),
    LOOPBACK_HOST: '127.0.0.1',
    ADDON_DISABLED_HINT: 'The add-on may be disabled in Thunderbird',
    CONNECTION_MAX_RETRIES: 0,
    CONNECTION_RETRY_DELAY_MS: 1000,
    readConnectionInfo: () => candidateIndex < candidates
      ? runtime.cachedCandidateList[candidateIndex].data
      : null,
    advanceToNextCandidate() {
      candidateIndex++;
      return runtime.readConnectionInfo();
    },
    clearConnectionCache() {},
    buildConnectionDiscoveryErrorMessage: () => 'Connection discovery failed',
    sanitizeJson: (data) => data,
    http: {
      Agent,
      request(options, onResponse) {
        const request = new EventEmitter();
        request.options = options;
        request.onResponse = onResponse;
        request.setTimeout = (timeoutMs, callback) => {
          request.timeoutMs = timeoutMs;
          request.onTimeout = callback;
        };
        request.write = (data) => { request.data = data; };
        request.end = () => { request.ended = true; };
        request.destroy = () => {
          request.destroyed = true;
          request.emit('error', new Error('socket destroyed'));
          request.emit('close');
        };
        requests.push(request);
        return request;
      },
    },
  };
  vm.createContext(runtime);
  vm.runInContext([
    snippet('BRIDGE HTTP REQUEST HELPERS'),
    snippet('BRIDGE FORWARDING'),
  ].join('\n'), runtime);
  return { runtime, requests };
}

function toolCall(name, args = {}) {
  return { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } };
}

function response(request, { statusCode = 200, complete = false } = {}) {
  const res = new EventEmitter();
  res.statusCode = statusCode;
  res.complete = complete;
  request.onResponse(res);
  return res;
}

function finishResponse(request, result = { jsonrpc: '2.0', id: 1, result: {} }) {
  const res = response(request, { complete: true });
  res.emit('data', Buffer.from(JSON.stringify(result)));
  res.emit('end');
  res.emit('close');
  request.emit('close');
}

describe('bridge request outcomes', () => {
  it('refuses outbound attachments and file exports before connection discovery', async () => {
    const { runtime, requests } = loadRequests();
    runtime.readConnectionInfo = () => assert.fail('Unexpected discovery');
    const file = '/documents/report.pdf';
    for (const [name, args] of [
      ['sendMail', { attachments: [file] }],
      ['saveDraft', { attachments: JSON.stringify([file]) }],
      ['replyToMessage', { inlineImages: [{ cid: 'logo', path: file }] }],
      ['updateDraft', { addAttachments: [file] }],
      ['forwardMessage', { attachments: [{ path: file }] }],
      ['dryRunCompose', { inlineImages: JSON.stringify([{ path: file }]) }],
      ['getMessage', { saveAttachments: true }],
      ['getMessages', { saveAttachments: 'true' }],
      ['saveMessage', { destDir: '/documents' }],
    ]) {
      const result = await runtime.forwardToThunderbird(toolCall(name, args));
      assert.equal(result.error.code, -32602, name);
      assert.ok(!result.error.message.includes(file));
    }
    assert.equal(requests.length, 0);
  });

  it('measures serialized request bytes as UTF-8 before HTTP', async () => {
    const { runtime, requests } = loadRequests();
    runtime.readConnectionInfo = () => assert.fail('Unexpected discovery');
    const result = await runtime.forwardToThunderbird(toolCall('searchMessages', { query: 'é'.repeat(16 * 1024 * 1024) }));
    assert.equal(result.error.code, -32602);
    assert.match(result.error.message, /32 MiB JSON limit/);
    assert.equal(requests.length, 0);
  });

  for (const [name, args] of [
    ['getMessage', { rawSource: true }],
    ['getMessage', { rawSource: 'true' }],
    ['getMessages', { rawSource: true }],
    ['getMessage', { rawSource: false }],
    ['getMessage', {}],
    ['getMessages', {}],
    ['displayMessage', {}],
  ]) {
    it(`${name} ${JSON.stringify(args)} outlasts the extension's 120 s server fetch`, async () => {
      const { runtime, requests } = loadRequests();
      const pending = runtime.forwardToThunderbird(toolCall(name, args));
      assert.equal(requests[0].timeoutMs, 150000);
      requests[0].onTimeout();
      await assert.rejects(pending, /timed out after 150 seconds/);
      assert.equal(requests[0].destroyed, true);
    });
  }

  for (const message of [
    toolCall('listFolders'),
    toolCall('updateMessage', { folderPath: 'mailbox://inbox', messageId: 'm', read: false }),
    { method: 'tools/list' },
  ]) {
    it(`keeps 30 seconds for ${JSON.stringify(message)}`, async () => {
      const { runtime, requests } = loadRequests();
      const pending = runtime.forwardToThunderbird(message);
      assert.equal(requests[0].timeoutMs, 30000);
      requests[0].onTimeout();
      await assert.rejects(pending, /timed out after 30 seconds/);
    });
  }

  for (const failure of ['request error', 'request close', 'response error', 'response aborted', 'response close']) {
    it(`does not replay a partial read after ${failure}`, async () => {
      const { runtime, requests } = loadRequests({ candidates: 2 });
      const pending = runtime.forwardToThunderbird(toolCall('getMessage'));
      const request = requests[0];
      if (failure.startsWith('request')) {
        request.emit(failure.slice('request '.length), new Error('request interrupted'));
      } else {
        const res = response(request);
        res.emit('data', Buffer.from('{"result":'));
        res.emit(failure.slice('response '.length), new Error('response interrupted'));
      }
      await assert.rejects(pending, /interrupted|closed before/);
      assert.equal(requests.length, 1);
    });
  }

  it('tries the next candidate when the connection is refused', async () => {
    const { runtime, requests } = loadRequests({ candidates: 2 });
    const pending = runtime.forwardToThunderbird(toolCall('getMessage'));
    requests[0].emit('error', Object.assign(new Error('refused'), { code: 'ECONNREFUSED' }));
    await new Promise(setImmediate);
    assert.equal(requests.length, 2);
    assert.equal(requests[1].timeoutMs, 150000);
    finishResponse(requests[1]);
    assert.equal((await pending).id, 1);
  });

  it('continues to retry an explicit authentication rejection', async () => {
    const { runtime, requests } = loadRequests({ candidates: 2 });
    const pending = runtime.forwardToThunderbird(toolCall('listFolders'));
    const rejected = response(requests[0], { statusCode: 403, complete: true });
    rejected.emit('end');
    requests[0].emit('close');
    await new Promise(setImmediate);
    assert.equal(requests.length, 2);
    finishResponse(requests[1]);
    assert.equal((await pending).id, 1);
  });

  it('settles success once despite normal close events and later errors', async () => {
    const { runtime, requests } = loadRequests();
    const pending = runtime.forwardToThunderbird(toolCall('listFolders'));
    const expected = { jsonrpc: '2.0', id: 1, result: { folders: [] } };
    finishResponse(requests[0], expected);
    requests[0].emit('error', new Error('late error'));
    assert.deepEqual(JSON.parse(JSON.stringify(await pending)), expected);
  });

  it('does not replace a timeout with a late successful response', async () => {
    const { runtime, requests } = loadRequests();
    const pending = runtime.forwardToThunderbird(toolCall('getMessage'));
    requests[0].onTimeout();
    finishResponse(requests[0]);
    await assert.rejects(pending, /timed out after 150 seconds/);
  });
});

describe('bridge response envelopes', () => {
  for (const id of [1, 0, '1', '0', 'request-id', null]) {
    it(`accepts a matching ${JSON.stringify(id)} response id`, async () => {
      const { runtime, requests } = loadRequests();
      const pending = runtime.forwardToThunderbird({ ...toolCall('listFolders'), id });
      const expected = { jsonrpc: '2.0', id, result: {} };
      finishResponse(requests[0], expected);
      assert.deepEqual(JSON.parse(JSON.stringify(await pending)), expected);
    });
  }

  for (const result of [null, false, 0, '', []]) {
    it(`accepts a present result ${JSON.stringify(result)}`, async () => {
      const { runtime, requests } = loadRequests();
      const pending = runtime.forwardToThunderbird(toolCall('listFolders'));
      const expected = { jsonrpc: '2.0', id: 1, result };
      finishResponse(requests[0], expected);
      assert.deepEqual(JSON.parse(JSON.stringify(await pending)), expected);
    });
  }

  it('passes through a valid JSON-RPC error', async () => {
    const { runtime, requests } = loadRequests();
    const pending = runtime.forwardToThunderbird(toolCall('listFolders'));
    const expected = { jsonrpc: '2.0', id: 1, error: { code: -32602, message: 'Invalid params', data: {} } };
    finishResponse(requests[0], expected);
    assert.deepEqual(JSON.parse(JSON.stringify(await pending)), expected);
  });

  for (const [name, reply] of [
    ['null', null],
    ['array', [{ jsonrpc: '2.0', id: 1, result: {} }]],
    ['string', 'not a response'],
    ['number', 1],
    ['boolean', true],
    ['missing version', { id: 1, result: {} }],
    ['wrong version', { jsonrpc: '1.0', id: 1, result: {} }],
    ['missing id', { jsonrpc: '2.0', result: {} }],
    ['wrong id', { jsonrpc: '2.0', id: 2, result: {} }],
    ['string id for numeric request', { jsonrpc: '2.0', id: '1', result: {} }],
    ['null id for numeric request', { jsonrpc: '2.0', id: null, result: {} }],
    ['missing result and error', { jsonrpc: '2.0', id: 1 }],
    ['both result and error', { jsonrpc: '2.0', id: 1, result: {}, error: { code: -32603, message: 'Error' } }],
    ['null error', { jsonrpc: '2.0', id: 1, error: null }],
    ['array error', { jsonrpc: '2.0', id: 1, error: [] }],
    ['string error', { jsonrpc: '2.0', id: 1, error: 'Error' }],
    ['missing error code', { jsonrpc: '2.0', id: 1, error: { message: 'Error' } }],
    ['string error code', { jsonrpc: '2.0', id: 1, error: { code: '-32603', message: 'Error' } }],
    ['fractional error code', { jsonrpc: '2.0', id: 1, error: { code: 0.5, message: 'Error' } }],
    ['missing error message', { jsonrpc: '2.0', id: 1, error: { code: -32603 } }],
    ['numeric error message', { jsonrpc: '2.0', id: 1, error: { code: -32603, message: 1 } }],
  ]) {
    it(`rejects ${name} without replaying the request`, async () => {
      const { runtime, requests } = loadRequests({ candidates: 2 });
      const pending = runtime.forwardToThunderbird(toolCall('getMessage'));
      finishResponse(requests[0], reply);
      await assert.rejects(pending, new RegExp(`port ${runtime.cachedCandidateList[0].data.port}.*something that is not Thunderbird MCP`));
      assert.equal(requests.length, 1);
    });
  }

  it('does not coerce a numeric response id to a string request id', async () => {
    const { runtime, requests } = loadRequests({ candidates: 2 });
    const pending = runtime.forwardToThunderbird({ ...toolCall('listFolders'), id: '0' });
    finishResponse(requests[0], { jsonrpc: '2.0', id: 0, result: {} });
    await assert.rejects(pending, new RegExp(`port ${runtime.cachedCandidateList[0].data.port}.*something that is not Thunderbird MCP`));
    assert.equal(requests.length, 1);
  });

  it('reports invalid JSON without logging the reply or trying another candidate', async () => {
    const { runtime, requests } = loadRequests({ candidates: 2 });
    const pending = runtime.forwardToThunderbird(toolCall('listFolders'));
    const res = response(requests[0], { complete: true });
    res.emit('data', Buffer.from('<html>private reply contents</html>'));
    res.emit('end');
    await assert.rejects(pending, (error) => {
      assert.match(error.message, new RegExp(`port ${runtime.cachedCandidateList[0].data.port}.*something that is not Thunderbird MCP.*invalid JSON`));
      assert.doesNotMatch(error.message, /private reply contents/);
      return true;
    });
    assert.equal(requests.length, 1);
  });

  it('validates the envelope after the JSON sanitization fallback', async () => {
    const { runtime, requests } = loadRequests();
    const expected = { jsonrpc: '2.0', id: 1, result: {} };
    runtime.sanitizeJson = (data) => {
      assert.equal(data, 'needs sanitizing');
      return JSON.stringify(expected);
    };
    const pending = runtime.forwardToThunderbird(toolCall('listFolders'));
    const res = response(requests[0], { complete: true });
    res.emit('data', Buffer.from('needs sanitizing'));
    res.emit('end');
    assert.deepEqual(JSON.parse(JSON.stringify(await pending)), expected);
  });

  it('rejects a malformed envelope from the JSON sanitization fallback', async () => {
    const { runtime, requests } = loadRequests({ candidates: 2 });
    runtime.sanitizeJson = () => JSON.stringify({ jsonrpc: '2.0', id: '1', result: {} });
    const pending = runtime.forwardToThunderbird(toolCall('listFolders'));
    const res = response(requests[0], { complete: true });
    res.emit('data', Buffer.from('needs sanitizing'));
    res.emit('end');
    await assert.rejects(pending, new RegExp(`port ${runtime.cachedCandidateList[0].data.port}.*something that is not Thunderbird MCP`));
    assert.equal(requests.length, 1);
  });

  it('names the selected port after a 403 advances to another candidate', async () => {
    const { runtime, requests } = loadRequests({ candidates: 3 });
    const pending = runtime.forwardToThunderbird(toolCall('listFolders'));
    const rejected = response(requests[0], { statusCode: 403, complete: true });
    rejected.emit('end');
    await new Promise(setImmediate);
    assert.equal(requests.length, 2);
    finishResponse(requests[1], { error: 'not a JSON-RPC response' });
    await assert.rejects(pending, new RegExp(`port ${runtime.cachedCandidateList[1].data.port}.*something that is not Thunderbird MCP`));
    assert.equal(requests.length, 2);
  });
});

describe('bridge loader startup', () => {
  it('relays stdio reads only to authenticated loopback, ignoring old host and save settings', async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-mcp-slim-stdio-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const token = 'ab'.repeat(32);
    const received = [];
    const tools = [{ name: 'getMessage' }];
    const image = { type: 'image', mimeType: 'image/png', data: 'iVBORw0KGgo=' };
    const server = createServer(async (req, res) => {
      let body = '';
      req.setEncoding('utf8');
      for await (const chunk of req) body += chunk;
      const message = JSON.parse(body);
      received.push({ message, host: req.headers.host, auth: req.headers.authorization });
      const result = message.method === 'tools/list' ? { tools } : { content: [image] };
      res.end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }));
    });
    server.listen(0, '127.0.0.1');
    t.after(() => server.close());
    await once(server, 'listening');
    const { port } = server.address();
    const file = path.join(dir, 'connection.json');
    fs.writeFileSync(file, JSON.stringify(slimConnection({ port, token, host: '127.0.0.2' })), { mode: 0o600 });
    const read = toolCall('getMessage', { folderPath: 'mailbox://inbox', messageId: 'm', includeInlineImages: true });
    const list = { jsonrpc: '2.0', id: 2, method: 'tools/list' };
    const pending = promisify(execFile)(process.execPath, [bridgePath], {
      env: {
        ...process.env, THUNDERBIRD_MCP_NO_AUTOSTART: '0', THUNDERBIRD_MCP_CONNECTION_FILE: file,
        THUNDERBIRD_MCP_HOST: '127.0.0.2', THUNDERBIRD_MCP_SAVE_ROOT: dir,
      },
      timeout: 5000,
    });
    pending.child.stdin.end(`${JSON.stringify(list)}\n${JSON.stringify(read)}\n`);
    const { stdout } = await pending;
    const replies = stdout.trim().split('\n').map(JSON.parse).sort((a, b) => a.id - b.id);
    assert.deepEqual(replies, [
      { jsonrpc: '2.0', id: 1, result: { content: [image] } },
      { jsonrpc: '2.0', id: 2, result: { tools } },
    ]);
    assert.deepEqual(received.sort((a, b) => a.message.id - b.message.id),
      [read, list].map(message => ({ message, host: `127.0.0.1:${port}`, auth: `Bearer ${token}` })));
  });

  for (const disabled of [false, true]) {
    it(`production startup ${disabled ? 'honors an explicit opt-out' : 'runs when require.main differs'}`, () => {
      let starts = 0;
      vm.runInNewContext(snippet('BRIDGE STARTUP'), {
        process: { env: disabled ? { THUNDERBIRD_MCP_NO_AUTOSTART: '1' } : {} },
        require: { main: {} },
        module: {},
        startBridge() { starts++; },
      });
      assert.equal(starts, disabled ? 0 : 1);
    });
  }

  for (const [mode, args] of [
    ['direct executable', [bridgePath]],
    ['bootstrap require', ['-e', `require(${JSON.stringify(bridgePath)})`]],
  ]) {
    it(`answers stdio from a ${mode}`, () => {
      const result = execFileSync(process.execPath, args, {
        input: '{"jsonrpc":"2.0","id":7,"method":"ping"}\n',
        env: { ...process.env, THUNDERBIRD_MCP_NO_AUTOSTART: '0' },
        timeout: 5000,
        encoding: 'utf8',
      });
      assert.deepEqual(JSON.parse(result), { jsonrpc: '2.0', id: 7, result: {} });
    });
  }

  it('can be required for exports without installing stdin handlers', () => {
    const result = execFileSync(process.execPath, ['-e', `
      const bridge = require(${JSON.stringify(bridgePath)});
      console.log(typeof bridge.startBridge + ':' + process.stdin.listenerCount('data'));
    `], {
      env: { ...process.env, THUNDERBIRD_MCP_NO_AUTOSTART: '1' },
      timeout: 5000,
      encoding: 'utf8',
    });
    assert.equal(result.trim(), 'function:0');
  });
});
