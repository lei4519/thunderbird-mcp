"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { loadPrivacyRuntime, getConstantDeclaration } = require("./privacy-access.cjs");
const { createResourceLoader } = require("./resource-loader.cjs");
const REFRESH_TIMER_TYPE = 1;
const HTTP_ACTIVITY = { ACTIVITY_TYPE_HTTP_TRANSACTION: 2, ACTIVITY_SUBTYPE_RESPONSE_HEADER: 0x5004 };

// The existing marker loaders cover individual helpers, not start/status.
// Load the complete production methods; only Thunderbird services are mocked.
function loadServerLifecycle(overrides = {}) {
  const source = fs.readFileSync(
    path.resolve(__dirname, "../../extension/mcp_server/api.js"), "utf8"
  );
  function markedSnippet(name) {
    const startMarker = `// BEGIN ${name}`;
    const endMarker = `// END ${name}`;
    const start = source.indexOf(startMarker);
    const end = source.indexOf(endMarker, start + startMarker.length);
    assert.ok(start >= 0, `${startMarker} missing`);
    assert.ok(end > start, `${endMarker} missing`);
    return source.slice(start, end);
  }

  // Reuse the access harness's preference services and production helpers, but
  // leave initialization to the real getAPI-scope code below, before start().
  const access = overrides.accessRuntime || loadPrivacyRuntime({
    initialize: false,
  });

  const state = {
    attempts: 0,
    servers: [],
    timers: [],
    channels: [],
    activityObservers: new Set(),
    nonce: 0,
    connectionWrites: [],
    pendingStops: [],
    connection: null,
    removals: 0,
    logs: [],
    ...overrides,
  };
  class HttpServer {
    constructor() {
      this.listening = false;
      this.binds = [];
      this.stops = 0;
      this.handlers = new Map();
      this.bindModes = [];
      state.servers.push(this);
    }
    registerPathHandler(path, handler) {
      if (path !== "/" && handler && state.handlerError) throw state.handlerError;
      if (handler) this.handlers.set(path, handler);
      else this.handlers.delete(path);
    }
    start(port) {
      this.binds.push(port);
      this.bindModes.push("loopback");
      const error = typeof state.bindError === "function" ? state.bindError(port, this.binds.length) : state.bindError;
      if (error) throw error;
      assert.ok(!state.servers.some(server => server.listening), "previous listener must stop before rebinding");
      this.listening = true;
      this.port = port;
    }
    stop(callback) {
      this.stops++;
      if (state.stopError) throw state.stopError;
      let result;
      if (!callback) {
        result = new Promise(resolve => { callback = resolve; });
      }
      const finish = () => {
        this.listening = false;
        if (typeof callback === "function") callback();
        else callback.onStopped();
      };
      if (state.holdStops) state.pendingStops.push(finish);
      else finish();
      return result;
    }
  }

  // Reuse the NetUtil read stub pattern from read-message-stream.test.cjs;
  // model channel events separately so cancellation and late delivery are tested.
  const NetUtil = {
    newChannel(options) {
      if (state.channelError) throw state.channelError;
      const url = new URL(options.uri);
      const mode = typeof state.probeResult === "function"
        ? state.probeResult(Number(url.port), state.channels.length)
        : state.probeResult || "ours";
      const channel = {
        ...options, url, mode, loadFlags: 0, headers: {}, cancelled: false,
        bytesRead: 0, readSizes: [], responseStatusText: "OK",
        get responseStatus() {
          if (state.statusError) throw state.statusError;
          return this.statusCode ?? state.responseStatus ?? (mode === "ours" ? 200 : 404);
        },
        get proxyInfo() {
          if (state.proxyError) throw state.proxyError;
          return state.proxyInfo ?? null;
        },
        getResponseVersion(major, minor) {
          if (state.versionError) throw state.versionError;
          [major.value, minor.value] = state.responseVersion || [1, 1];
        },
        QueryInterface() {
          if (state.queryError) throw state.queryError;
          return this;
        },
        setRequestHeader(name, value) { this.headers[name] = value; },
        visitResponseHeaders(visitor) {
          for (const [name, value] of Object.entries(this.responseHeaders || state.responseHeaders || {})) {
            visitor.visitHeader(name, value);
          }
        },
        cancel() {
          this.cancelled = true;
          if (state.cancelError) throw state.cancelError;
        },
        deliver(bytes) {
          this.listener.onDataAvailable(this, { bytes, channel: this }, this.bytesRead, bytes.length);
        },
        reportResponseHead() {
          for (const observer of state.activityObservers) {
            observer.observeActivity(this, HTTP_ACTIVITY.ACTIVITY_TYPE_HTTP_TRANSACTION,
              HTTP_ACTIVITY.ACTIVITY_SUBTYPE_RESPONSE_HEADER, 0, 0, "normalized headers");
          }
        },
        respond() {
          if (mode === "timeout") return;
          let body = "foreign response";
          if (state.httpd) {
            const headers = Object.entries(this.headers).map(([name, value]) => `${name}: ${value}\r\n`).join("");
            this.requestWire = `${this.requestMethod} ${url.pathname} HTTP/1.1\r\nHost: ${url.host}\r\n${headers}\r\n`;
            this.exchange = state.httpd.request(this.requestWire);
            const [head, responseBody] = this.exchange.wire.split("\r\n\r\n");
            this.statusCode = Number(/^HTTP\/1\.1 (\d+)/.exec(head)?.[1]);
            this.responseHeaders = Object.fromEntries(head.split("\r\n").slice(1).map(line => {
              const colon = line.indexOf(":");
              return [line.slice(0, colon), line.slice(colon + 1).trim()];
            }));
            body = responseBody;
          } else if (mode === "ours") {
            const res = { setStatusLine() {}, setHeader() {}, write(value) { body = value; } };
            this.handler({ path: url.pathname, method: this.requestMethod }, res);
          }
          if (mode !== "inconclusive") {
            if (state.responseHeadReceived !== false) this.reportResponseHead();
            this.listener.onStartRequest(this);
            for (const chunk of state.bodyChunks || [body]) {
              if (!this.cancelled) this.deliver(chunk);
            }
          }
          this.listener.onStopRequest(this, 0);
        },
        asyncOpen(listener) {
          this.listener = listener;
          if (state.asyncOpenError) throw state.asyncOpenError;
          this.handler = state.servers.find(server => server.listening && server.port === Number(url.port))?.handlers.get(url.pathname);
          if (!state.holdProbes) queueMicrotask(() => this.respond());
        },
      };
      state.channels.push(channel);
      return channel;
    },
    readInputStreamToString(stream, count) {
      if (state.readError) throw state.readError;
      stream.channel.readSizes.push(count);
      stream.channel.bytesRead += count;
      const result = stream.bytes.slice(0, count);
      stream.bytes = stream.bytes.slice(count);
      return result;
    },
  };

  const connectionPath = "/mock-tmp/thunderbird-mcp-slim/connection.json";
  const sandbox = {
    TextEncoder,
    ...access.prefNames,
    toolAccess: access.policy,
    readAccessListPref: access.readAccessListPref,
    buildTools: access.buildTools,
    getConfiguredGetMessagesLimit: access.getConfiguredGetMessagesLimit,
    MCP_DEFAULT_PORT: 8765,
    MCP_MAX_PORT_ATTEMPTS: 10,
    CONNECTION_FILE_REFRESH_MS: 30000,
    console: {
      log: (...args) => state.logs.push(args),
      warn: (...args) => state.logs.push(args),
      error: (...args) => state.logs.push(args),
    },
    ChromeUtils: {
      generateQI: () => function () { return this; },
      importESModule(uri) {
        if (uri.startsWith("resource://thunderbird-mcp-slim/httpd.sys.mjs")) {
          state.attempts++;
          if (state.importError) throw state.importError;
          return { HttpServer };
        }
        if (uri === "resource://gre/modules/NetUtil.sys.mjs") return { NetUtil };
        if (uri === "resource:///modules/MailServices.sys.mjs") return { MailServices: state.mail };
        return {};
      },
    },
    Services: {
      appinfo: { OS: "WINNT", processID: 4242 },
      uuid: access.Services.uuid,
      prefs: {
        ...access.Services.prefs,
      },
      io: { newURI() { throw { name: "NS_ERROR_FILE_NOT_FOUND" }; } },
      dirsvc: {
        get: (key) => {
          if (state.profileDirs?.[key]) return state.profileDirs[key];
          if (key !== "TmpD") throw new Error("Directory unavailable");
          return {
            append() {},
            exists: () => true,
            isSymlink: () => false,
            clone: () => ({
              path: connectionPath,
              append() {},
              exists: () => state.connection !== null,
              remove() { state.connection = null; },
            }),
          };
        },
      },
    },
    Ci: {
      nsIPrefBranch: access.Ci.nsIPrefBranch,
      nsIFile: { DIRECTORY_TYPE: 1 }, nsITimer: { TYPE_ONE_SHOT: 0, TYPE_REPEATING_SLACK: REFRESH_TIMER_TYPE },
      nsIRequest: { LOAD_ANONYMOUS: 1, LOAD_BYPASS_CACHE: 2, INHIBIT_CACHING: 4, LOAD_FRESH_CONNECTION: 8 },
      nsIChannel: { LOAD_INITIAL_DOCUMENT_URI: 16 }, nsIHttpChannel: "http",
      nsIHttpChannelInternal: "httpInternal", nsIProxiedChannel: "proxy",
      nsIHttpActivityObserver: HTTP_ACTIVITY, nsIHttpActivityDistributor: "activity",
    },
    Cr: { NS_BINDING_ABORTED: "aborted" },
    Cc: {
      "@mozilla.org/network/http-activity-distributor;1": {
        getService() {
          if (state.activityServiceError) throw state.activityServiceError;
          return {
            addObserver(observer) {
              if (state.activityAddError) throw state.activityAddError;
              state.activityObservers.add(observer);
            },
            removeObserver(observer) {
              state.activityObservers.delete(observer);
              if (state.activityRemoveError) throw state.activityRemoveError;
            },
          };
        },
      },
      "@mozilla.org/network/file-output-stream;1": {
        createInstance: () => ({
          init() { if (state.writeError) throw state.writeError; },
        }),
      },
      "@mozilla.org/intl/converter-output-stream;1": {
        createInstance: () => ({
          init() {},
          writeString(data) {
            state.connection = JSON.parse(data);
            state.connectionWrites.push(state.connection);
          },
          close() {},
        }),
      },
      "@mozilla.org/timer;1": {
        createInstance() {
          if (state.timerCreateFailures > 0) {
            state.timerCreateFailures--;
            throw new Error("timer creation failed");
          }
          const timer = {
            cancelled: false,
            initWithCallback(callback, delay, type) {
              this.callback = callback;
              this.delay = delay;
              this.type = type;
              const error = type === 0 ? state.probeTimerError : state.timerError;
              if (error) throw error;
            },
            cancel() {
              this.cancelled = true;
              if (this.type === 0 && state.probeTimerCancelError) throw state.probeTimerCancelError;
            },
          };
          state.timers.push(timer);
          return timer;
        },
      },
    },
    generateAuthToken() {
      if (state.nonceError && state.nonce > 0) throw state.nonceError;
      return (++state.nonce).toString(16).padStart(64, "0");
    },
    readConnectionInfo: () => ({ path: connectionPath, data: state.connection }),
    removeConnectionInfo() {
      state.removals++;
      state.connection = null;
    },
  };
  if (state.extensionRoot) {
    // Execute the entire Experiment, including getAPI's import order. The
    // ordinary lifecycle fixtures below intentionally load smaller snippets.
    const rootURI = { resolve: name => state.extensionRoot + name };
    state.resources = createResourceLoader(new Map([[
      rootURI.resolve("tool-access.js"),
      fs.readFileSync(path.resolve(__dirname, "../../extension/tool-access.js"), "utf8"),
    ]]));
    sandbox.Cu = { importGlobalProperties() {} };
    sandbox.ExtensionCommon = { ExtensionAPI: class {} };
    sandbox.context = { extension: { id: "thunderbird-mcp-slim@lei4519.github.io", rootURI } };
    sandbox.Services.scriptloader = state.resources.scriptloader;
    sandbox.Services.obs = { notifyObservers() {} };
    sandbox.Cc["@mozilla.org/network/protocol;1?name=resource"] = {
      getService: () => state.resources.protocol,
    };
    sandbox.Cc["@mozilla.org/security/random-generator;1"] = {
      createInstance: () => ({ generateRandomBytes: count => new Uint8Array(count).fill(++state.nonce) }),
    };
    const importESModule = sandbox.ChromeUtils.importESModule;
    sandbox.ChromeUtils.importESModule = uri => {
      if (uri === "resource://gre/modules/AddonManager.sys.mjs") {
        return { AddonManager: { addAddonListener() {}, removeAddonListener() {} } };
      }
      if (uri.startsWith("resource://thunderbird-mcp-slim/httpd.sys.mjs")) {
        assert.ok(state.resources.substitutions.has("thunderbird-mcp-slim"));
        assert.equal(state.resources.loads.length, 1, "load Tool Access before starting the listener");
      }
      return importESModule(uri);
    };
    vm.createContext(sandbox);
    vm.runInContext(source + `
      this.experiment = new mcpServer();
      this.api = this.experiment.getAPI(context).mcpServer;
      this.shutdown = () => this.experiment.onShutdown(false);
    `, sandbox, { filename: "api.js" });
    return { api: sandbox.api, sandbox, state, NetUtil, access };
  }
  vm.createContext(sandbox);
  vm.runInContext([
    ...["DEFAULT_GET_MESSAGES_LIMIT", "MAX_GET_MESSAGES_LIMIT", "MAX_REQUEST_BODY",
      "UNDISABLEABLE_TOOLS", "GROUP_ORDER", "GROUP_LABELS", "CRUD_ORDER"].map(getConstantDeclaration),
    markedSnippet("CONNECTION INFO REFRESH HELPERS"),
    markedSnippet("LISTENER OWNERSHIP HELPERS"),
    `this.probeSettings = { maxBytes: LISTENER_PROBE_MAX_BYTES, timeoutMs: LISTENER_PROBE_TIMEOUT_MS };
     this.shutdown = function () { ${markedSnippet("SERVER SHUTDOWN")} };`,
    `this.getAPI = function () {
      ${markedSnippet("SERVER INSTANCE STATE")}
      ${getConstantDeclaration("tools")}
      ${getConstantDeclaration("ALL_TOOL_NAMES")}
      ${markedSnippet("TOOL ACCESS STATE")}
      return {
        ${markedSnippet("SERVER LIFECYCLE")}
        ${markedSnippet("OPTIONS ACCESS API")}
      };
    };
    this.api = this.getAPI();`,
  ].join("\n"), sandbox);
  return { api: sandbox.api, sandbox, state, NetUtil, access };
}

module.exports = { loadServerLifecycle, REFRESH_TIMER_TYPE, HTTP_ACTIVITY };
