"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const {
  loadContactRuntime, FakeVCardPropertyEntry, FakeVCardProperties,
  FakeFlatCard, FakeAddrBookCard, FakeAddressBook,
} = require("./helpers/contact-runtime.cjs");

describe("getContact", () => {
  it("preserves duplicate addresses with distinct types and case", () => {
    const card = new FakeAddrBookCard({ UID: "duplicates" }, new FakeVCardProperties([
      new FakeVCardPropertyEntry("fn", {}, "text", "Unchanged"),
      new FakeVCardPropertyEntry("email", { pref: "1", type: "work" }, "text", "same@example.com"),
      new FakeVCardPropertyEntry("email", { type: "home" }, "text", "SAME@example.com"),
    ]));
    const book = new FakeAddressBook({ cards: [card] });
    const runtime = loadContactRuntime({ books: [book] });
    const contact = structuredClone(runtime.getContact(card.UID));
    assert.deepEqual(contact.emails, [
      { type: "work", address: "same@example.com" }, { type: "home", address: "SAME@example.com" },
    ]);
  });

  it("finds a UID across books and skips mailing lists", () => {
    const primary = new FakeVCardPropertyEntry("email", { type: ["WORK", "internet"], pref: "1", group: "item1" }, "text", "first@example.com");
    const second = new FakeVCardPropertyEntry("email", { type: "home", pref: "2" }, "text", "second@example.com");
    const extra = new FakeVCardPropertyEntry("url", { group: "item1" }, "uri", "https://example.com");
    const properties = new FakeVCardProperties([second, extra, primary]);
    const card = new FakeAddrBookCard({ UID: "existing" }, properties);
    const mailingList = Object.assign(new FakeFlatCard({ UID: "existing", DisplayName: "A mailing list" }), { isMailList: true });
    const first = new FakeAddressBook({ cards: [mailingList] });
    const book = new FakeAddressBook({ UID: "second-book", dirName: "Second Book", cards: [card] });
    const runtime = loadContactRuntime({ books: [first, book] });

    const before = runtime.getContact(card.UID);
    assert.equal(before.addressBook, book.dirName);
    assert.equal(before.email, "first@example.com");
    assert.deepEqual(structuredClone(before.emails), [
      { type: "work", address: "first@example.com" }, { type: "home", address: "second@example.com" },
    ]);
    assert.deepEqual(properties.getAllEntriesSorted("email"), [primary, second]);
    assert.deepEqual(properties.getAllEntries("email"), [second, primary]);
  });

  it("rejects invalid IDs and missing contacts", () => {
    const card = new FakeFlatCard({ UID: "existing", DisplayName: "Unchanged" });
    const book = new FakeAddressBook({ cards: [card] });
    const runtime = loadContactRuntime({ books: [book] });
    for (const id of [undefined, "", 42]) {
      assert.match(runtime.getContact(id).error, /contactId must be a non-empty string/);
    }
    assert.match(runtime.getContact("missing").error, /Contact not found/);
  });
});
