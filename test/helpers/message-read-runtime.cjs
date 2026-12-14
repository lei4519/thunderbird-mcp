"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const CLEAR = "Content-Type: text/plain\r\n\r\nvisible";
const source = fs.readFileSync(path.resolve(__dirname, "../../extension/mcp_server/api.js"), "utf8");

function snippet(name) {
  const start = source.indexOf(`// BEGIN ${name}`);
  const end = source.indexOf(`// END ${name}`, start);
  assert.ok(start >= 0 && end > start, `Missing production marker: ${name}`);
  return source.slice(start, end);
}

const readTools = new vm.Script([
  snippet("MCP TEXT SANITIZATION"), snippet("MESSAGE TEXT CONVERSION"),
  snippet("INLINE ATTACHMENT BASE64 HELPERS"), snippet("INLINE IMAGE CONTENT HELPERS"),
  snippet("RAW MIME PARSING HELPERS"), snippet("RAW MIME ATTACHMENT HELPERS"),
  snippet("ENCRYPTED MESSAGE GUARD"), snippet("MESSAGE READ TOOLS"),
  source.slice(source.indexOf("async function displayMessage("), source.indexOf("// END MESSAGE VIEW HELPERS")),
].join("\n"), { filename: "api.js message read tools" });

function byteStream(bytes) {
  let offset = 0;
  return {
    available: () => bytes.length - offset,
    read(count) {
      const chunk = bytes.slice(offset, offset + count);
      offset += chunk.length;
      return chunk;
    },
  };
}

function loadRead(options = {}) {
  const calls = {
    rawOpenAttempts: 0, rawOpens: 0, rawCloses: 0, rawFetches: [], fetchCancellations: [],
    mime: [], timers: [], parts: [], displayed: 0,
  };
  const clock = { now: 1000 };
  const access = { allowed: options.allowed === true, account: true, disabled: new Set() };
  const raw = options.raw ?? CLEAR;
  const mime = options.mime ?? { contentType: "text/plain", body: "visible" };
  const flags = { Offline: 0x80, Partial: 0x400 };
  const folder = {
    URI: "mailbox://fixture/folder",
    server: { type: options.serverType ?? (options.uncached ? "imap" : "none") },
    getUriForMsg: () => "message-uri",
    getMsgInputStream() {
      calls.rawOpenAttempts++;
      if (options.uncached) throw new Error("Message is not available offline");
      calls.rawOpens++;
      const stream = byteStream(raw);
      if (options.readError) stream.read = () => { throw new Error("Raw stream failed"); };
      if (options.noProgress) stream.read = () => "";
      stream.close = () => { calls.rawCloses++; };
      return stream;
    },
  };
  const hdr = {
    folder, messageKey: 1, messageId: "original@example.test", subject: "Original",
    author: "author@example.test", recipients: "recipient@example.test", date: 0,
    flags: (options.offline ?? !options.uncached) ? flags.Offline : 0,
  };
  const location = { folderPath: "folder", key: hdr.messageKey, id: hdr.messageId };
  const findMessage = () => access.account ? { msgHdr: hdr, folder, location } : { error: "Account access denied" };
  const messageService = {
    getUrlForUri: () => ({ spec: "mailbox://fixture" }),
    streamMessage(...args) {
      calls.rawFetches.push(args);
      const listener = args[1];
      const request = { cancel(status) { calls.fetchCancellations.push(status); } };
      let offset = 0;
      calls.startFetch = () => listener.onStartRequest(request);
      calls.deliverRaw = chunk => {
        listener.onDataAvailable(request, byteStream(chunk), offset, chunk.length);
        offset += chunk.length;
      };
      calls.stopFetch = () => listener.onStopRequest(request, 0);
      if (!options.deferFetch) queueMicrotask(() => {
        calls.startFetch();
        for (const chunk of options.fetchChunks ?? [raw]) calls.deliverRaw(chunk);
        calls.stopFetch();
      });
    },
  };

  const display = { header: null };
  const messageBrowser = { contentWindow: { get gMessage() { return display.header; } } };
  function requestDisplay(msgHdr) {
    calls.displayed++;
    if (!options.deferDisplay) display.header = msgHdr;
  }
  const tabmail = {
    tabInfo: [{ chromeBrowser: { contentWindow: { messageBrowser } } }],
    openTab(name, { msgHdr }) {
      requestDisplay(msgHdr);
      const tab = { mode: { name }, get message() { return display.header; } };
      this.tabInfo.push(tab);
      return tab;
    },
  };
  const document = { getElementById: id => id === "messageBrowser" ? messageBrowser : tabmail };
  const MailUtils = {
    displayMessageInFolderTab: requestDisplay,
    openMessageInNewWindow(msgHdr) {
      requestDisplay(msgHdr);
      return { document };
    },
  };
  function MsgHdrToMimeMessage(msg, _listener, callback, _allowDownload, mimeOptions) {
    calls.mime.push(mimeOptions);
    if (options.mimeError) throw new Error("MIME parser failed");
    calls.deliverMime = value => callback(msg, value);
    if (!options.deferMime) calls.deliverMime(mime);
  }

  const api = vm.createContext({
    TextDecoder, Uint8Array, atob, btoa, DOMParser: options.DOMParser,
    Date: class extends Date { static now() { return clock.now; } },
    Cr: { NS_BASE_STREAM_CLOSED: "NS_BASE_STREAM_CLOSED", NS_BINDING_ABORTED: "NS_BINDING_ABORTED" },
    Ci: { nsITimer: { TYPE_ONE_SHOT: 0 }, nsMsgMessageFlags: flags },
    Cc: {
      "@mozilla.org/timer;1": { createInstance() {
        const timer = {
          cancelled: false,
          initWithCallback(callback, delay) { this.callback = callback; this.delay = delay; },
          cancel() { this.cancelled = true; },
        };
        calls.timers.push(timer);
        return timer;
      } },
    },
    refreshTimer(ms, notify) {
      display.poll = () => { clock.now += ms; notify(); };
    },
    Services: { wm: { getMostRecentWindow: () => ({ document }) } },
    MailServices: { messageServiceFromURI: () => messageService },
    Components: { isSuccessCode: status => status === 0 },
    ChromeUtils: {
      generateQI: () => function () { return this; },
      importESModule(url) {
        if (url.endsWith("/MailUtils.sys.mjs")) return { MailUtils };
        if (url.endsWith("/MimeMessage.sys.mjs")) return { MsgHdrToMimeMessage };
        throw new Error(`Unexpected module: ${url}`);
      },
    },
    NetUtil: {
      readInputStreamToString: (stream, count) => stream.read(count),
      newChannel: ({ uri }) => ({ uri, cancelled: 0, cancel() { this.cancelled++; } }),
      asyncFetch(channel, callback) {
        const entry = { channel, closes: 0 };
        entry.deliver = () => {
          const stream = byteStream("abc");
          stream.close = () => { entry.closes++; };
          callback(stream, 0);
        };
        calls.parts.push(entry);
        if (!options.deferParts) entry.deliver();
      },
    },
    findMessage, readLocatedMessage: findMessage,
    isToolEnabled: name => !access.disabled.has(name),
    PREF_ALLOW_ENCRYPTED_MESSAGES: "encrypted",
    isPrivacyOptInEnabled: () => access.allowed,
    getUserTags: () => [],
    getConfiguredGetMessagesLimit: () => 20,
  });
  readTools.runInContext(api);
  return {
    api, calls, clock, access, hdr, display,
    get: ({ raw, inline } = {}) => api.getMessage(hdr.messageId, "folder", "text", raw, inline),
    batch(count, raw = false) {
      const refs = Array.from({ length: count }, (_, i) => ({ messageId: "message-" + i, folderPath: "folder" }));
      return api.getMessages(refs, "text", raw);
    },
  };
}

module.exports = { CLEAR, loadRead };
