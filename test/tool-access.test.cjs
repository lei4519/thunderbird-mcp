"use strict";
const { it } = require("node:test");
const assert = require("node:assert/strict");
const { loadPrivacyRuntime } = require("./helpers/privacy-access.cjs");

it("exposes exactly the Slim inventory, with one narrowly scoped mutation", async () => {
  const runtime = loadPrivacyRuntime({ legacy: true });
  const config = await runtime.options.getToolAccessConfig();
  const listed = (await runtime.http("tools/list")).result.tools;
  assert.deepEqual(listed.map(t => t.name).sort(), Array.from(runtime.policy.legacyTools).sort());
  assert.deepEqual(Array.from(config.tools.filter(t => t.crud !== "read"), t => t.name), ["updateMessage"]);
  assert.ok(listed.every(t => !t.group && !t.crud));
  const schema = listed.find(t => t.name === "updateMessage").inputSchema;
  assert.equal(schema.additionalProperties, false);
  assert.ok(listed.every(t => !t.inputSchema.oneOf && !t.inputSchema.anyOf && !t.inputSchema.allOf));
  assert.deepEqual(Object.keys(schema.properties).sort(), ["folderPath", "messageId", "messageIds", "read"]);
});

it("rejects deleted tools on direct authenticated calls, not just discovery", async () => {
  const runtime = loadPrivacyRuntime();
  for (const name of ["sendMail", "saveDraft", "updateDraft", "replyToMessage", "forwardMessage", "dryRunCompose",
    "deleteMessages", "emptyJunk", "emptyTrash", "applyFilters", "createFilter", "updateFilter", "deleteFilter",
    "reorderFilters", "createFolder", "moveFolder", "renameFolder", "deleteFolder", "repairFolder",
    "createVirtualFolder", "deleteVirtualFolder", "saveMessage", "saveAttachments", "setAccountAccess",
    ...["Contact", "Event", "Task"].flatMap(kind => ["create", "update", "delete"].map(verb => verb + kind))]) {
    const result = await runtime.http("tools/call", { name, arguments: {} });
    assert.match(result.error.message, /Unknown tool|Tool is disabled/, name);
  }
  for (const name of ["getMessage", "getMessages"]) {
    const response = await runtime.http("tools/call", { name, arguments: { saveAttachments: true } });
    assert.match(response.error.message, /Unknown parameter: saveAttachments/);
  }
  assert.equal(runtime.calls.length, 0);
});

it("enforces every disabled tool server-side across restarts", async () => {
  const runtime = loadPrivacyRuntime();
  const config = await runtime.options.getToolAccessConfig();
  const denied = Array.from(config.tools.filter(t => !t.undisableable), t => t.name);
  assert.equal((await runtime.options.setToolAccess(denied, 7, config.revision)).success, true);
  const next = loadPrivacyRuntime({ values: runtime.values });
  assert.equal((await next.options.getToolAccessConfig()).getMessagesLimit, 7);
  const listed = (await next.http("tools/list")).result.tools;
  assert.deepEqual(listed.map(t => t.name).sort(), ["getAccountAccess", "listAccounts", "listFolders"]);
  for (const name of denied) {
    assert.match((await next.http("tools/call", { name, arguments: {} })).error.message, /Tool is disabled/);
  }
  assert.equal(next.calls.length, 0);
});
