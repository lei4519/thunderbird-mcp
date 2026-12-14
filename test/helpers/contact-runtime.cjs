"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const source = fs.readFileSync(path.resolve(__dirname, "../../extension/mcp_server/api.js"), "utf8");

function snippet(name) {
  const startMarker = `// BEGIN ${name}`;
  const endMarker = `// END ${name}`;
  const start = source.indexOf(startMarker);
  const end = source.indexOf(endMarker, start);
  assert.ok(start >= 0 && end > start, `Missing api.js block: ${name}`);
  return source.slice(start, end);
}

const VCARD_PROPERTY = "_vCard";
const VCARD_VERSION = "4.0";

class FakeVCardPropertyEntry {
  constructor(name, params, type, value) {
    Object.assign(this, { name, params, type, value });
  }
}

class FakeVCardProperties {
  constructor(entries = []) {
    this.entries = entries.slice();
  }

  getAllEntries(name) {
    return this.entries.filter(entry => entry.name === name);
  }

  getAllEntriesSorted(name) {
    // Native VCardProperties uses the parameter as-is, not parseInt. This is
    // the same ordering that AddrBookCard's primaryEmail getter uses.
    let nextPref = 101;
    return this.getAllEntries(name)
      .map(entry => ({ entry, pref: entry.params.pref || nextPref++ }))
      .sort((a, b) => a.pref - b.pref)
      .map(item => item.entry);
  }

  getAllValuesSorted(name) {
    return this.getAllEntriesSorted(name).map(entry => entry.value);
  }

  getFirstEntry(name) {
    return this.getAllEntries(name)[0] || null;
  }

  getFirstValue(name) {
    return this.getFirstEntry(name)?.value ?? null;
  }

}

class FakeFlatCard {
  constructor(properties = {}) {
    this.stored = new Map(Object.entries(properties));
    this.isMailList = false;
  }

  get supportsVCard() { return false; }

  getProperty(name, fallback = "") {
    return this.stored.has(name) ? this.stored.get(name) : fallback;
  }

  get emailAddresses() {
    return [this.primaryEmail, this.getProperty("SecondEmail", "")].filter(Boolean);
  }

}

for (const [field, property] of Object.entries({
  UID: "UID", displayName: "DisplayName", firstName: "FirstName",
  lastName: "LastName", primaryEmail: "PrimaryEmail",
})) {
  Object.defineProperty(FakeFlatCard.prototype, field, {
    configurable: true,
    get() { return this.getProperty(property, ""); },
  });
}

class FakeAddrBookCard extends FakeFlatCard {
  constructor(properties = {}, vCardProperties = new FakeVCardProperties()) {
    super(properties);
    this._vCardProperties = vCardProperties;
  }

  get supportsVCard() { return true; }
  get vCardProperties() { return this._vCardProperties; }

  get displayName() { return this.vCardProperties.getFirstValue("fn") || ""; }
  get firstName() { return this.getNamePart(1); }
  get lastName() { return this.getNamePart(0); }

  getNamePart(index) {
    const name = this.vCardProperties.getFirstValue("n");
    if (!Array.isArray(name)) return "";
    return Array.isArray(name[index]) ? name[index].join(" ") : name[index];
  }

  get primaryEmail() { return this.vCardProperties.getAllValuesSorted("email")[0] ?? ""; }

  get emailAddresses() { return this.vCardProperties.getAllValuesSorted("email"); }

}

// AddrBookCard reads cached scalars until the first vCard access. After that,
// even a failed parse changes what its scalar getters see. The parse outcomes
// are supplied by tests; this fixture intentionally does not parse vCard text.
class FakeStoredCard extends FakeAddrBookCard {
  constructor({ properties = {}, raw = "", entries = [], parseMode = "valid" } = {}) {
    super({ ...properties, [VCARD_PROPERTY]: raw }, new FakeVCardProperties(entries));
    this.parseMode = parseMode;
    this.parsed = false;
    this.stats = { parses: 0, emailReads: 0, rawReads: 0, events: [] };
  }

  getProperty(name, fallback = "") {
    if (name === VCARD_PROPERTY) this.stats.rawReads++;
    this.stats.events.push(name);
    return super.getProperty(name, fallback);
  }

  get vCardProperties() {
    if (!this.parsed) {
      this.parsed = true;
      this.stats.parses++;
      this.stats.events.push("parse");
      if (this.parseMode === "empty") {
        this._vCardProperties = new FakeVCardProperties([
          new FakeVCardPropertyEntry("version", {}, "text", VCARD_VERSION),
        ]);
      } else if (this.parseMode === "null") {
        this._vCardProperties = null;
      }
    }
    if (this.parseMode === "throw") throw new Error("Invalid stored vCard");
    return this._vCardProperties;
  }

  get displayName() { return this.parsed ? super.displayName : this.getProperty("DisplayName"); }
  get firstName() { return this.parsed ? super.firstName : this.getProperty("FirstName"); }
  get lastName() { return this.parsed ? super.lastName : this.getProperty("LastName"); }
  get primaryEmail() { return this.parsed ? super.primaryEmail : this.getProperty("PrimaryEmail"); }
  get emailAddresses() {
    this.stats.emailReads++;
    return super.emailAddresses;
  }
}

class FakeAddressBook {
  constructor({ URI = "jsaddrbook://fixture.sqlite", dirName = "Fixture Book", cards = [] } = {}) {
    Object.assign(this, { URI, dirName, childCards: cards });
  }
}

function loadContactRuntime({ books = [] } = {}) {
  const sandbox = vm.createContext({ MailServices: { ab: { directories: books } } });
  vm.runInContext([
    snippet("SEARCH RESULT LIMITS"),
    snippet("CONTACT FIELD HELPERS"),
    snippet("CONTACT SEARCH"),
    snippet("CONTACT TOOL HANDLERS"),
    "this.limits = { DEFAULT_MAX_RESULTS, MAX_SEARCH_RESULTS_CAP };",
  ].join("\n"), sandbox, { filename: "contact-runtime.api.js" });
  return sandbox;
}

module.exports = {
  loadContactRuntime, FakeVCardPropertyEntry, FakeVCardProperties,
  FakeFlatCard, FakeAddrBookCard, FakeStoredCard, FakeAddressBook,
};
