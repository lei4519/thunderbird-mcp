"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { loadFolderTools } = require("./helpers/folder-tools.cjs");
const { ATTRIB, OPS, makeSearchTerm } = require("./helpers/search-terms.cjs");

const VIRTUAL_FLAG = 0x20;
const VIEW_NAME = "Invoices";

const DENIED_ACCOUNT = "account2";
const HIDDEN_ACCOUNT = "account9";

function makeHarness({ denied = [] } = {}) {
  const events = [];
  const folders = [];
  const mutations = [];
  const servers = [1, 2, 9].map(index => ({
    key: `server${index}`, type: "none", hidden: index === 9,
  }));
  const accounts = servers.map((server, i) => ({
    key: `account${i === 2 ? 9 : i + 1}`, incomingServer: server, identities: [],
  }));

  function folder(parent, name, flags = 0, server = parent?.server) {
    const result = {
      name, server, flags, isServer: !parent,
      URI: parent ? `${parent.URI}/${encodeURIComponent(name)}` : `mailbox://${server.key}`,
      failures: {},
      get msgDatabase() {
        return { close() { if (result.failures.close) throw new Error("database close failed"); } };
      },
      set msgDatabase(value) {
        assert.equal(value, null);
        events.push(["release", result.URI]);
      },
    };
    folders.push(result);
    return result;
  }

  const root = folder(null, "Local folders", 0, servers[0]);
  const otherRoot = folder(null, "Other account", 0, servers[1]);
  const hiddenRoot = folder(null, "Unified folders", 0, servers[2]);
  const source = folder(root, "Receipts");
  const otherSource = folder(otherRoot, "Private receipts");
  const hiddenSource = folder(hiddenRoot, "Unified inbox");

  const virtualFolderHelper = {
    wrapVirtualFolder(target) {
      events.push(["wrap", target.URI]);
      if (target.failures.wrap) throw new Error("wrapper unavailable");
      return {
        virtualFolder: target,
        get searchFolderURIs() {
          if (target.failures.scope) throw new Error("scope unreadable");
          return target.definition.scope;
        },
        get searchFolders() { throw new Error("Creating scope lookup must never be used while listing"); },
        set searchFolders(value) { mutations.push(value); },
        get searchTerms() {
          if (target.failures.terms) throw new Error("conditions unreadable");
          return target.definition.terms;
        },
        set searchTerms(value) { mutations.push(value); },
        get onlineSearch() {
          if (target.failures.online) throw new Error("online setting unreadable");
          return target.definition.online;
        },
        set onlineSearch(value) { mutations.push(value); },
        cleanUpMessageDatabase() {
          try { target.msgDatabase.close(true); }
          finally { target.msgDatabase = null; }
        },
      };
    },
  };
  const runtime = loadFolderTools({
    accounts, folders,
    isAccountAllowed: key => !denied.includes(key),
    virtualFolderHelper,
  });

  function view(parent = root, name = VIEW_NAME) {
    const target = folder(parent, name, VIRTUAL_FLAG);
    const term = makeSearchTerm();
    term.attrib = term.value.attrib = ATTRIB.Subject;
    term.op = OPS.Contains;
    term.booleanAnd = true;
    term.value.str = "invoice";
    target.definition = { scope: source.URI, terms: [term], online: false };
    return target;
  }

  function assertNoMutation() { assert.deepEqual(mutations, []); }
  return { runtime, events, root, otherRoot, hiddenRoot, source, otherSource, hiddenSource, view, assertNoMutation };
}

function wasReleased(h, target) {
  return h.events.some(([event, uri]) => event === "release" && uri === target.URI);
}

describe("saved-search listing reveals only wholly accessible views", () => {
  it("uses listAccounts account keys and canonical scope through production dispatch", async () => {
    const h = makeHarness();
    const target = h.view();
    const accountRows = h.runtime.listAccounts();
    const result = await h.runtime.callTool("listVirtualFolders", { accountId: accountRows[0].id });
    assert.equal(result.length, 1);
    assert.equal(result[0].accountId, "account1");
    assert.equal(result[0].name, VIEW_NAME);
    assert.equal(result[0].path, target.URI);
    assert.deepEqual(Array.from(result[0].searchFolders), [h.source.URI]);
    assert.deepEqual(structuredClone(result[0].terms), [
      { attrib: "subject", op: "contains", booleanAnd: true, value: "invoice" },
    ]);
    assert.equal(result[0].onlineSearch, false);
    assert.ok(wasReleased(h, target));
    h.assertNoMutation();
  });

  for (const accountId of ["server1", "missing", DENIED_ACCOUNT, HIDDEN_ACCOUNT, 123, {}, [], null, ""]) {
    it(`rejects unavailable or malformed account ID ${JSON.stringify(accountId)} before wrapping views`, () => {
      const h = makeHarness({ denied: [DENIED_ACCOUNT] });
      h.view();
      assert.equal(typeof h.runtime.listVirtualFolders(accountId).error, "string");
      assert.deepEqual(h.events, []);
      h.assertNoMutation();
    });
  }

  for (const problem of ["restricted scope", "hidden scope", "wildcard", "mixed wildcard", "unresolved", "empty", "scope getter", "terms getter", "online getter"]) {
    it(`omits the entire view for ${problem} and releases its database`, () => {
      const h = makeHarness({ denied: [DENIED_ACCOUNT] });
      const target = h.view(h.root, "Private metadata must not appear");
      if (problem === "restricted scope") target.definition.scope += `|${h.otherSource.URI}`;
      if (problem === "hidden scope") target.definition.scope += `|${h.hiddenSource.URI}`;
      if (problem === "wildcard") target.definition.scope = "*";
      if (problem === "mixed wildcard") target.definition.scope += "|*";
      if (problem === "unresolved") target.definition.scope += "|mailbox://missing";
      if (problem === "empty") target.definition.scope = "";
      if (problem === "scope getter") target.failures.scope = true;
      if (problem === "terms getter") target.failures.terms = true;
      if (problem === "online getter") target.failures.online = true;
      const result = h.runtime.listVirtualFolders();
      assert.deepEqual(Array.from(result), []);
      assert.ok(wasReleased(h, target));
      h.assertNoMutation();
    });
  }

  it("skips hidden and inaccessible view folders without wrapping or revealing their metadata", () => {
    const h = makeHarness({ denied: [DENIED_ACCOUNT] });
    h.view(h.hiddenRoot, "Unified private view");
    h.view(h.otherRoot, "Restricted private view");
    assert.deepEqual(Array.from(h.runtime.listVirtualFolders()), []);
    assert.deepEqual(h.events, []);
    h.assertNoMutation();
  });

  it("omits unreadable wrappers without preventing another safe view from being returned", () => {
    const h = makeHarness();
    const broken = h.view(h.root, "Broken");
    broken.failures.wrap = true;
    const safe = h.view(h.root, "Safe");
    const result = h.runtime.listVirtualFolders();
    assert.deepEqual(Array.from(result, row => row.path), [safe.URI]);
    assert.ok(wasReleased(h, safe));
    h.assertNoMutation();
  });

  it("omits a view whose cleanup fails, releases its handle and continues listing", () => {
    const h = makeHarness();
    const broken = h.view(h.root, "Unreadable database");
    broken.failures.close = true;
    const safe = h.view(h.root, "Safe");
    const result = h.runtime.listVirtualFolders();
    assert.deepEqual(Array.from(result, row => row.path), [safe.URI]);
    assert.ok(wasReleased(h, broken));
    assert.ok(wasReleased(h, safe));
    h.assertNoMutation();
  });
});
