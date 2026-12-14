"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { loadPrivacyRuntime } = require("./helpers/privacy-access.cjs");

const reference = loadPrivacyRuntime();
const { prefNames } = reference;
const currentState = JSON.parse(reference.values.get(prefNames.PREF_TOOL_ACCESS_STATE));
const CURRENT_RELEASE = "0.11.0";
const required = ["getAccountAccess", "listAccounts", "listFolders"];

// Searched setToolAccess tests: no shared save helper. Exercise the real
// snapshot API, rather than mirroring preference or access calculations.
async function saveSelection(runtime, disabled, limit = 10) {
  const { revision } = await runtime.options.getToolAccessConfig();
  return runtime.options.setToolAccess(disabled, limit, revision);
}
function addedTool(name, release) {
  return {
    policyTransform: source => source.replace("const introducedIn = Object.freeze({",
      `const introducedIn = Object.freeze({ ${name}: ${JSON.stringify(release)},`),
    schemaTransform: source => source.replace("return definitions;",
      `definitions.push({ name: ${JSON.stringify(name)}, group: "system", crud: "read",
        description: "Future fixture", inputSchema: { type: "object", properties: {} } }); return definitions;`),
  };
}

describe("production tool introduction registry", () => {
  it("covers every production tool and keeps the permanent legacy inventory separate", () => {
    const names = reference.buildTools().map(tool => tool.name);
    assert.equal(reference.policy.legacyTools.length, 24);
    assert.equal(new Set(reference.policy.legacyTools).size, 24);
    for (const name of names) {
      assert.ok(reference.policy.legacyTools.includes(name) || Object.hasOwn(reference.policy.introducedIn, name), name);
    }
    for (const [name, release] of Object.entries(reference.policy.introducedIn)) {
      assert.ok(!reference.policy.legacyTools.includes(name), name);
      assert.ok(names.includes(name), name);
      assert.ok(reference.policy.compareReleases(release, "0.9.3") > 0);
      assert.ok(!required.includes(name));
    }
    assert.doesNotThrow(() => reference.policy.considerTools([], null, names));
  });

  it("refuses an unregistered future tool instead of silently calling it legacy", async () => {
    const runtime = loadPrivacyRuntime({ legacy: true, schemaTransform: addedTool("futureTool", "0.11.0").schemaTransform });
    assert.throws(() => runtime.policy.considerTools([], null, runtime.tools.map(tool => tool.name)), /Missing introduction release/);
    assert.equal((await runtime.options.getToolAccessConfig()).mode, "error");
    assert.deepEqual((await runtime.http("tools/list")).result.tools.map(tool => tool.name).sort(), required);
    assert.equal(runtime.writes.length, 0);
  });

  it("compares complete releases numerically", () => {
    for (const [lower, higher] of [["0.9.10", "0.10.0"], ["0.10.2", "0.10.10"], ["0.99.0", "1.0.0"]]) {
      assert.equal(reference.policy.compareReleases(lower, higher), -1);
      assert.equal(reference.policy.compareReleases(higher, lower), 1);
      assert.equal(reference.policy.compareReleases(higher, higher), 0);
    }
  });
});

describe("production Tool Access upgrade migration", () => {
  it("never applies upgrade defaults retroactively, and remembers customization after enable-all", async () => {
    const runtime = loadPrivacyRuntime({ legacy: true });
    assert.equal((await saveSelection(runtime, ["updateMessage"])).success, true);
    assert.deepEqual(JSON.parse(runtime.values.get(prefNames.PREF_DISABLED_TOOLS)), ["updateMessage"]);
    assert.equal((await saveSelection(runtime, [])).success, true);
    assert.equal(runtime.values.has(prefNames.PREF_DISABLED_TOOLS), false);
    const next = loadPrivacyRuntime({ legacy: true, values: runtime.values, ...addedTool("futureTool", "0.12.0") });
    assert.deepEqual(JSON.parse(next.values.get(prefNames.PREF_DISABLED_TOOLS)), ["futureTool"]);
    assert.equal(JSON.parse(next.values.get(prefNames.PREF_TOOL_ACCESS_STATE)).consideredRelease, "0.12.0");
    assert.equal(next.isToolEnabled("listFilters"), true);
  });

  it("keeps untouched users unrestricted through later releases", () => {
    const first = loadPrivacyRuntime({ legacy: true });
    const next = loadPrivacyRuntime({ legacy: true, values: first.values, ...addedTool("futureTool", "0.12.0") });
    assert.equal(next.isToolEnabled("futureTool"), true);
    assert.equal(next.values.has(prefNames.PREF_DISABLED_TOOLS), false);
    assert.equal(JSON.parse(next.values.get(prefNames.PREF_TOOL_ACCESS_STATE)).customized, false);
  });

  for (const release of ["0.12.0", "0.13.0"]) {
    it(`detects an unseen tool in ${release}, including next-release and skipped-release upgrades`, () => {
      const first = loadPrivacyRuntime({ legacy: true, initial: { PREF_DISABLED_TOOLS: '["getMessage"]' } });
      const before = JSON.parse(first.values.get(prefNames.PREF_DISABLED_TOOLS));
      const next = loadPrivacyRuntime({ legacy: true, values: first.values, ...addedTool("futureTool", release) });
      assert.deepEqual(JSON.parse(next.values.get(prefNames.PREF_DISABLED_TOOLS)), [...before, "futureTool"]);
      assert.equal(JSON.parse(next.values.get(prefNames.PREF_TOOL_ACCESS_STATE)).consideredRelease, release);
    });
  }

  it("does not consider registered tools that are absent from the shipped catalog", () => {
    const future = addedTool("futureTool", "0.12.0");
    const first = loadPrivacyRuntime({ legacy: true, initial: { PREF_DISABLED_TOOLS: '["getMessage"]' }, policyTransform: future.policyTransform });
    const state = JSON.parse(first.values.get(prefNames.PREF_TOOL_ACCESS_STATE));
    assert.equal(state.consideredRelease, CURRENT_RELEASE);
    assert.ok(!state.consideredTools.includes("futureTool"));
    const next = loadPrivacyRuntime({ legacy: true, values: first.values, ...future });
    assert.equal(next.isToolEnabled("futureTool"), false);
  });

});

describe("Tool Access corruption, failures and revisions", () => {
  const invalidStates = [
    "", "{", "null", "[]", "true", 1, true,
    JSON.stringify({ ...currentState, version: 2 }),
    JSON.stringify({ ...currentState, customized: "true" }),
    JSON.stringify({ ...currentState, extra: true }),
    JSON.stringify({ ...currentState, consideredTools: undefined }),
    ...[null, "0.10", "v0.10.0", "0.10.0-rc1", "00.10.0", "0.9.3", "0.9007199254740992.0"]
      .map(consideredRelease => JSON.stringify({ ...currentState, consideredRelease })),
    ...[[], ["updateMessage"], [...currentState.consideredTools, 1], [...currentState.consideredTools, "__all__"],
      [...currentState.consideredTools, "updateMessage"]].map(consideredTools => JSON.stringify({ ...currentState, consideredTools })),
  ];
  for (const [index, raw] of invalidStates.entries()) {
    it(`leaves invalid tracking state ${index} untouched and blocks optional tools`, async () => {
      const runtime = loadPrivacyRuntime({ legacy: true, initial: {
        PREF_DISABLED_TOOLS: '["getMessage"]', PREF_TOOL_ACCESS_STATE: raw,
      } });
      const config = await runtime.options.getToolAccessConfig();
      assert.equal(config.mode, "error");
      assert.ok(config.tools.every(tool => tool.enabled === tool.undisableable));
      assert.deepEqual((await runtime.http("tools/list")).result.tools.map(tool => tool.name).sort(), required);
      assert.match((await runtime.http("tools/call", { name: "listFilters", arguments: {} })).error.message, /Tool is disabled/);
      assert.equal(runtime.writes.length, 0);
      assert.equal(runtime.values.get(prefNames.PREF_TOOL_ACCESS_STATE), raw);
    });
  }

  for (const name of ["PREF_DISABLED_TOOLS", "PREF_TOOL_ACCESS_STATE"]) {
    it(`does not migrate or repair unreadable ${name}`, async () => {
      const runtime = loadPrivacyRuntime({ legacy: true, unreadable: [name] });
      assert.equal((await runtime.options.getToolAccessConfig()).mode, "error");
      assert.equal(runtime.isToolEnabled("getMessage"), false);
      assert.equal(runtime.isToolEnabled("listAccounts"), true);
      assert.equal(runtime.writes.length, 0);
    });
  }

  for (const failAt of [1, 2, 3]) {
    it(`an interrupted explicit enable-all repair stays blocked at write ${failAt}, including after restart`, async () => {
      let writes = 0;
      const first = loadPrivacyRuntime({ legacy: true, initial: { PREF_TOOL_ACCESS_STATE: "{" }, beforeWrite() {
        if (++writes === failAt) throw new Error("Interrupted repair");
      } });
      assert.ok((await saveSelection(first, [])).error);
      const next = loadPrivacyRuntime({ legacy: true, values: first.values });
      assert.equal((await next.options.getToolAccessConfig()).mode, "error");
      assert.equal(next.isToolEnabled("getMessage"), false);
      assert.equal((await saveSelection(next, [])).success, true);
      assert.equal(next.isToolEnabled("getMessage"), true);
      assert.equal(JSON.parse(next.values.get(prefNames.PREF_TOOL_ACCESS_STATE)).customized, true);
    });
  }

  it("retains first-time customization after a save's tracking write fails", async () => {
    const first = loadPrivacyRuntime({ legacy: true });
    first.writeErrors.add(prefNames.PREF_TOOL_ACCESS_STATE);
    assert.ok((await saveSelection(first, ["getMessage"])).error);
    assert.equal(first.isToolEnabled("updateMessage"), true);
    assert.equal(first.values.get(prefNames.PREF_TOOL_ACCESS_CUSTOMIZED), true);
    const next = loadPrivacyRuntime({ legacy: true, values: first.values });
    assert.equal(JSON.parse(next.values.get(prefNames.PREF_TOOL_ACCESS_STATE)).customized, true);
    assert.equal((await saveSelection(next, [])).success, true);
    const future = loadPrivacyRuntime({ legacy: true, values: next.values, ...addedTool("futureTool", "0.12.0") });
    assert.equal(future.isToolEnabled("futureTool"), false);
  });

  for (const failAt of [2, 3]) {
    it(`retains absent-catalog denials when repair fails at write ${failAt}`, async () => {
      let writes = 0;
      const first = loadPrivacyRuntime({ legacy: true, initial: {
        PREF_DISABLED_TOOLS: '["futureTool"]', PREF_TOOL_ACCESS_STATE: "{",
      }, beforeWrite() {
        if (++writes === failAt) throw new Error("Interrupted repair");
      } });
      assert.ok((await saveSelection(first, [])).error);
      assert.deepEqual(JSON.parse(first.values.get(prefNames.PREF_DISABLED_TOOLS)), ["__all__", "futureTool"]);
      const next = loadPrivacyRuntime({ legacy: true, values: first.values });
      assert.equal((await saveSelection(next, [])).success, true);
      assert.deepEqual(JSON.parse(next.values.get(prefNames.PREF_DISABLED_TOOLS)), ["futureTool"]);
      const future = loadPrivacyRuntime({ legacy: true, values: next.values, ...addedTool("futureTool", "0.12.0") });
      assert.equal(future.isToolEnabled("futureTool"), false);
    });
  }

  it("requires an access edit to repair corruption, not an unchanged or limit-only save", async () => {
    const runtime = loadPrivacyRuntime({ legacy: true, initial: { PREF_TOOL_ACCESS_STATE: "{" } });
    const config = await runtime.options.getToolAccessConfig();
    const disabled = config.tools.filter(tool => !tool.undisableable).map(tool => tool.name);
    assert.ok((await runtime.options.setToolAccess(disabled, 7, config.revision)).error);
    assert.equal(runtime.writes.length, 0);
  });

  for (const key of ["PREF_DISABLED_TOOLS", "PREF_TOOL_ACCESS_STATE"]) {
    for (const pair of [["{", "["], [true, false], [1, 2]]) {
      it(`rejects a stale repair when raw ${key} changes from ${JSON.stringify(pair[0])} to ${JSON.stringify(pair[1])}`, async () => {
        const runtime = loadPrivacyRuntime({ legacy: true, initial: { [key]: pair[0] } });
        const { revision } = await runtime.options.getToolAccessConfig();
        runtime.values.set(prefNames[key], pair[1]);
        assert.match((await runtime.options.setToolAccess([], 10, revision)).error, /Reload/);
        assert.equal(runtime.writes.length, 0);
        assert.equal(runtime.values.get(prefNames[key]), pair[1]);
      });
    }
  }

  it("rejects missing tokens and tokens issued before a VM reload", async () => {
    const first = loadPrivacyRuntime();
    const { revision } = await first.options.getToolAccessConfig();
    const next = loadPrivacyRuntime({ legacy: true, values: first.values });
    assert.match((await next.options.setToolAccess([], 10)).error, /Reload/);
    assert.match((await next.options.setToolAccess([], 10, revision)).error, /Reload/);
    assert.equal(next.writes.length, 0);
  });
});
