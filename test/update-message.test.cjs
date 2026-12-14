"use strict";

const { it } = require("node:test");
const assert = require("node:assert/strict");
const { loadServerLifecycle } = require("./helpers/server-lifecycle.cjs");

// Execute the complete Experiment and its authenticated HTTP handler. Only
// Thunderbird services, the message database and the socket are fixtures.
async function start(t) {
  const writes = [];
  const accounts = ["work", "personal"].map(key => ({
    key, identities: [], incomingServer: { prettyName: key, type: "imap" },
  }));
  const messages = ["a@test", "b@test"].map((messageId, messageKey) => ({ messageId, messageKey }));
  const folders = accounts.map(({ key, incomingServer }) => ({
    URI: `imap://${key}/Inbox`, server: incomingServer, flags: 0, updateFolder() {},
    msgDatabase: {
      getMsgHdrForMessageID: id => messages.find(m => m.messageId === id),
      listAllKeys: () => messages.map(m => m.messageKey),
      containsKey: k => k in messages,
      getMsgHdrForKey: k => messages[k],
    },
    markMessagesRead(headers, read) { writes.push([key, Array.from(headers, h => h.messageId), read]); },
  }));
  for (const account of accounts) {
    account.incomingServer.getFilterList = () => ({ filterCount: 0 });
  }
  const mail = {
    accounts: { accounts, getAccount: key => accounts.find(a => a.key === key), findAccountForServer: server => accounts.find(a => a.incomingServer === server) },
    folderLookup: { getFolderForURL: uri => folders.find(f => f.URI === uri) },
  };
  const { api, sandbox, state } = loadServerLifecycle({ extensionRoot: "file:///test/", mail });
  t.after(() => sandbox.shutdown());
  sandbox.Ci.nsMsgMessageFlags = { Expunged: 8 };
  sandbox.Services.prefs.setStringPref("extensions.thunderbird-mcp.allowedAccounts", '["personal"]');
  const started = await api.start();
  assert.equal(started.success, true, started.error);
  function call(name, args = {}) {
    const bytes = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });
    return new Promise(resolve => {
      let body = "";
      state.servers[0].handlers.get("/")({
        method: "POST", getHeader: key => key === "Authorization" ? `Bearer ${state.connection.token}` : String(bytes.length),
        bodyInputStream: { bytes, available: () => bytes.length, channel: { readSizes: [], bytesRead: 0 } },
      }, {
        processAsync() {}, setStatusLine() {}, setHeader() {}, write(data) { body += data; },
        finish() {
          const response = JSON.parse(body);
          resolve(response.error || JSON.parse(response.result.content[0].text));
        },
      });
    });
  }
  return { api, folders, writes, call };
}

const mark = { messageId: "a@test", folderPath: "imap://work/Inbox", read: true };
it("requires explicit grants, isolates accounts and revokes the last grant", async t => {
  const { api, call, writes } = await start(t);
  assert.deepEqual(await call("listAccounts"), []);
  assert.match((await call("updateMessage", mark)).error, /not accessible/);
  assert.equal((await api.setAccountAccess(["work"])).success, true);
  assert.deepEqual((await call("listAccounts")).map(a => a.id), ["work"]);
  assert.match((await call("updateMessage", { ...mark, folderPath: "imap://personal/Inbox" })).error, /not accessible/);
  assert.deepEqual((await call("listFilters")).map(a => a.accountId), ["work"]);
  assert.match((await call("listFilters", { accountId: "personal" })).error, /not accessible/);
  const result = await call("updateMessage", mark);
  assert.equal(result.updated, 1, JSON.stringify(result));
  const batch = { messageIds: ["a@test", "b@test"], folderPath: mark.folderPath, read: false };
  assert.equal((await call("updateMessage", batch)).updated, 2);
  assert.equal((await api.setAccountAccess([])).success, true);
  assert.deepEqual(await call("listAccounts"), []);
  assert.match((await call("updateMessage", mark)).error, /not accessible/);
  assert.deepEqual(writes, [["work", ["a@test"], true], ["work", ["a@test", "b@test"], false]]);
});

it("rejects extra or ambiguous arguments before changing read state", async t => {
  const { api, call, writes, folders } = await start(t);
  await api.setAccountAccess(["work"]);
  for (const key of ["moveTo", "copyTo", "trash", "flagged", "starred", "tags", "addTags", "removeTags", "constructor"]) {
    for (const value of [null, false, ["tag"], "imap://work/Archive"]) {
      assert.match((await call("updateMessage", { ...mark, [key]: value })).message, /Unknown parameter/);
    }
  }
  for (const invalid of [{ read: undefined }, { read: "true" }, { read: 0 }, { read: null }, { messageId: "" },
    { messageId: undefined }, { messageId: undefined, messageIds: [] }, { messageIds: ["b@test"] },
    { messageId: undefined, messageIds: Array(201).fill("a@test") }]) {
    const result = await call("updateMessage", { ...mark, ...invalid });
    assert.ok(result.error || result.message, JSON.stringify(result));
  }
  folders[0].flags = 0x20;
  assert.ok((await call("updateMessage", mark)).error);
  assert.deepEqual(writes, []);
});
