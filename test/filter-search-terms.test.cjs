"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const {
  ATTRIB, OPS, ACTIONS, ATTACHMENT_FLAG,
  LEGACY_ATTRIB, LEGACY_ACTIONS, FILTER_TYPES, makeCi, makeSearchTerm,
} = require("./helpers/search-terms.cjs");

const source = fs.readFileSync(path.resolve(__dirname, "../extension/mcp_server/api.js"), "utf8");
const snippets = ["FILTER SEARCH TERM HELPERS", "FILTER TOOL HANDLERS"].map(name => {
  const start = source.indexOf(`// BEGIN ${name}`);
  const end = source.indexOf(`// END ${name}`, start);
  assert.ok(start >= 0 && end > start, `Missing api.js block: ${name}`);
  return source.slice(start, end);
}).join("\n");

function listRule(searchTerms, actions = [], { name = "Invoices", ci = makeCi() } = {}) {
  const rule = {
    filterName: name, enabled: true, temporary: false,
    filterType: FILTER_TYPES.InboxRule | FILTER_TYPES.Manual,
    searchTerms, actionCount: actions.length, getActionAt: i => actions[i],
  };
  const account = {
    key: "account",
    incomingServer: {
      prettyName: "Personal",
      getFilterList: () => ({ filterCount: 1, getFilterAt: i => i === 0 ? rule : null }),
    },
  };
  const runtime = vm.createContext({
    Ci: ci, isAccountAllowed: id => id === account.key,
    MailServices: { accounts: { getAccount: id => id === account.key ? account : null } },
  });
  vm.runInContext(snippets, runtime);
  return structuredClone(runtime.listFilters(account.key)[0].filters[0]);
}

function nativeTerm(attrib, op, member, value, fields = {}) {
  const term = makeSearchTerm();
  term.attrib = term.value.attrib = attrib;
  term.op = op;
  term.booleanAnd = true;
  term.value[member] = value;
  return Object.assign(term, fields);
}

function allTerm(booleanAnd) {
  return {
    matchAll: true, booleanAnd,
    get attrib() { throw new Error("ALL has no attribute"); },
    get op() { throw new Error("ALL has no operator"); },
    get value() { throw new Error("ALL has no value"); },
  };
}

describe("listFilters reads native rule values", () => {
  for (const [attrib, member, value, expectedName, expectedValue] of [
    [ATTRIB.AgeInDays, "age", 30, "ageInDays", "30"],
    [ATTRIB.Size, "size", 1024, "size", "1024"],
    [ATTRIB.Priority, "priority", 4, "priority", "4"],
    [ATTRIB.MsgStatus, "status", 2, "status", "2"],
    [ATTRIB.JunkPercent, "junkPercent", 90, "junkPercent", "90"],
    [ATTRIB.JunkStatus, "junkStatus", 2, "junkStatus", "junk"],
    [ATTRIB.HasAttachmentStatus, "status", ATTACHMENT_FLAG, "hasAttachment", ""],
    [ATTRIB.Keywords, "str", "$label1", "tag", "$label1"],
    [ATTRIB.Date, "date", new Date(2026, 0, 1).getTime() * 1000, "date", "2026-01-01"],
    [ATTRIB.Date, "date", Date.parse("2026-01-02T03:04:05Z") * 1000, "date", "2026-01-02T03:04:05.000Z"],
  ]) {
    it(`reads ${expectedName} from the native ${member} member as ${expectedValue}`, () => {
      const term = nativeTerm(attrib, OPS.Is, member, value);
      assert.deepEqual(listRule([term]).terms, [
        { attrib: expectedName, op: "is", booleanAnd: true, value: expectedValue },
      ]);
    });
  }

  for (const [op, name] of [[OPS.IsInAB, "isInAB"], [OPS.IsntInAB, "isntInAB"]]) {
    it(`preserves the ${name} operator on address book conditions`, () => {
      const term = nativeTerm(ATTRIB.Sender, op, "str", "jsaddrbook://abook.sqlite");
      assert.equal(listRule([term]).terms[0].op, name);
    });
  }

  it("keeps arbitrary headers, custom IDs, and database properties distinct", () => {
    const header = nativeTerm(ATTRIB.OtherHeader + 3, OPS.Contains, "str", "bulk", { arbitraryHeader: "X-Mailer" });
    const custom = nativeTerm(ATTRIB.Custom, OPS.Is, "str", "yes", { customId: "addon#sticker", booleanAnd: false });
    const property = nativeTerm(ATTRIB.HdrProperty, OPS.Contains, "str", "v", { hdrProperty: "x-custom" });
    const { terms } = listRule([header, custom, property]);
    assert.deepEqual(terms[0], { attrib: "otherHeader", op: "contains", booleanAnd: true, value: "bulk", header: "X-Mailer" });
    assert.deepEqual(terms[1], { attrib: "custom", op: "is", booleanAnd: false, value: "yes", customId: "addon#sticker" });
    assert.equal(terms[2].hdrProperty, "x-custom");
    assert.equal(terms[2].value, "v");
  });

  it("reports unreadable condition values as empty strings", () => {
    const term = nativeTerm(ATTRIB.Subject, OPS.Contains, "str", "x");
    term.value = { get str() { throw new Error("NS_ERROR_ILLEGAL_VALUE"); } };
    assert.equal(listRule([term]).terms[0].value, "");
  });

  it("distinguishes typed, valueless, and custom actions", () => {
    const { actions } = listRule([], [
      { type: ACTIONS.MarkRead }, { type: ACTIONS.KillThread },
      { type: ACTIONS.MoveToFolder, targetFolderUri: "imap://a/b" },
      { type: ACTIONS.CopyToFolder, targetFolderUri: "imap://a/c" },
      { type: ACTIONS.ChangePriority, priority: 6 }, { type: ACTIONS.JunkScore, junkScore: 100 },
      { type: ACTIONS.Custom, customId: "addon#archive", strValue: "2026" },
    ]);
    assert.deepEqual(actions, [
      { type: "markRead" }, { type: "killThread" },
      { type: "moveToFolder", value: "imap://a/b" }, { type: "copyToFolder", value: "imap://a/c" },
      { type: "changePriority", value: "6" }, { type: "junkScore", value: "100" },
      { type: "custom", customId: "addon#archive", value: "2026" },
    ]);
  });

  it("reads Thunderbird 102 label actions through the native label member", () => {
    const ci = makeCi({ actions: LEGACY_ACTIONS, attribs: LEGACY_ATTRIB });
    const rule = listRule([], [{ type: LEGACY_ACTIONS.Label, label: 5 }], { ci });
    assert.deepEqual(rule.actions, [{ type: "label", value: "5" }]);
  });

  it("preserves quotes, Unicode and Unicode separators in valid text", () => {
    const text = 'Zażółć "gęślą" 日本語\u2028next\u2029last';
    const stored = listRule([nativeTerm(ATTRIB.Subject, OPS.Contains, "str", text)],
      [{ type: ACTIONS.AddTag, strValue: text }], { name: text });
    assert.equal(stored.name, text);
    assert.equal(stored.terms[0].value, text);
    assert.equal(stored.actions[0].value, text);
  });
});

describe("listFilters identifies rules matching all messages", () => {
  it("does not report an empty native rule as matching all messages", () => {
    // nsMsgSearchOfflineMail::MatchTerms returns !Filtering for an empty list:
    // https://searchfox.org/comm-central/source/mailnews/search/src/nsMsgLocalSearch.cpp
    const listed = listRule([]);
    assert.notEqual(listed.matchAll, true);
    assert.equal(listed.terms.length, 0);
  });

  it("reports native ALL as matchAll without exposing a bogus condition", () => {
    const listed = listRule([allTerm(true)]);
    assert.equal(listed.matchAll, true);
    assert.equal(listed.terms.length, 0);
  });

  for (const booleanAnd of [true, false]) {
    for (const allFirst of [false, true]) {
      it(`retains compound conditions and their operator, AND=${booleanAnd}, ALL first=${allFirst}`, () => {
        const condition = { attrib: "subject", op: "contains", value: "invoice", booleanAnd };
        const term = nativeTerm(ATTRIB.Subject, OPS.Contains, "str", "invoice", { booleanAnd });
        const all = allTerm(booleanAnd);
        const listed = listRule(allFirst ? [all, term] : [term, all]);
        assert.notEqual(listed.matchAll, true);
        const expectedAll = { matchAll: true, booleanAnd };
        assert.deepEqual(listed.terms, allFirst ? [expectedAll, condition] : [condition, expectedAll]);
      });
    }
  }

  it("only collapses a lone ALL, leaving multiple native terms explicit", () => {
    const listed = listRule([allTerm(true), allTerm(false)]);
    assert.notEqual(listed.matchAll, true);
    assert.deepEqual(listed.terms, [
      { matchAll: true, booleanAnd: true }, { matchAll: true, booleanAnd: false },
    ]);
  });

  it("keeps real conditions, including an empty subject value", () => {
    const listed = listRule([nativeTerm(ATTRIB.Subject, OPS.IsEmpty, "str", "")]);
    assert.notEqual(listed.matchAll, true);
    assert.equal(listed.terms.length, 1);
    assert.deepEqual({ ...listed.terms[0] }, {
      attrib: "subject", op: "isEmpty", booleanAnd: true, value: "",
    });
  });

  it("does not infer matchAll when native terms cannot be read", () => {
    for (const firstTerm of [undefined, { matchAll: true }]) {
      const listed = listRule({
        *[Symbol.iterator]() {
          if (firstTerm) yield firstTerm;
          throw new Error("native terms unavailable");
        },
      });
      assert.notEqual(listed.matchAll, true);
    }
  });
});
