"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const {
  loadContactRuntime, FakeVCardPropertyEntry, FakeVCardProperties, FakeFlatCard, FakeAddrBookCard,
} = require("./helpers/contact-runtime.cjs");

const helpers = loadContactRuntime();

function plain(value) {
  return JSON.parse(JSON.stringify(value));
}

function makeFlatCard(properties = {}) {
  return new FakeFlatCard({
    UID: "flat-uid",
    DisplayName: "Flat Contact",
    PrimaryEmail: "flat@example.com",
    FirstName: "Flat",
    LastName: "Contact",
    ...properties,
  });
}

describe("contact birthday normalization", () => {
  it("accepts API and serialized full-date forms", () => {
    assert.equal(helpers.normalizeContactBirthday("1980-04-15"), "1980-04-15");
    assert.equal(helpers.normalizeContactBirthday("19800415"), "1980-04-15");
  });

  it("accepts yearless birthdays and emits canonical forms", () => {
    assert.equal(helpers.normalizeContactBirthday("--04-15"), "--04-15");
    assert.equal(helpers.normalizeContactBirthday("--0415"), "--04-15");
  });

  it("rejects impossible and malformed dates", () => {
    assert.equal(helpers.normalizeContactBirthday("2023-02-29"), null);
    assert.equal(helpers.normalizeContactBirthday("--13-01"), null);
    assert.equal(helpers.normalizeContactBirthday("04-15"), null);
    assert.equal(helpers.normalizeContactBirthday(" "), null);
    assert.equal(helpers.normalizeContactBirthday("--02-29"), "--02-29");
    assert.equal(helpers.normalizeContactBirthday("2000-02-29"), "2000-02-29");
  });
});

describe("contact field reads", () => {
  it("formats vCard-backed cards with the full contact shape", () => {
    const vCardProperties = new FakeVCardProperties([
      new FakeVCardPropertyEntry("email", { type: "WORK" }, "text", "ada.work@example.com"),
      new FakeVCardPropertyEntry("email", { pref: "1" }, "text", "ada@example.com"),
      new FakeVCardPropertyEntry("tel", { type: "WORK" }, "text", "+48 111"),
      new FakeVCardPropertyEntry("tel", { type: ["voice", "cell"] }, "uri", "tel:+48 222"),
      new FakeVCardPropertyEntry(
        "adr",
        { type: "home" },
        "text",
        ["PO 1", "Apt 2", ["Main St", "Floor 3"], "Warsaw", "Mazovia", "00-001", "Poland"]
      ),
      new FakeVCardPropertyEntry("org", {}, "text", ["Example Corp", "Research"]),
      new FakeVCardPropertyEntry("title", {}, "text", "Engineer"),
      new FakeVCardPropertyEntry("note", {}, "text", ["line one", "line two"]),
      new FakeVCardPropertyEntry("bday", {}, "date", "--0415"),
    ]);
    const card = {
      UID: "vcard-uid",
      supportsVCard: true,
      vCardProperties,
      displayName: "Ada Example",
      primaryEmail: "ada@example.com",
      firstName: "Ada",
      lastName: "Example",
    };

    assert.deepEqual(plain(helpers.formatContact(card, {
      dirName: "Personal",
      URI: "jsaddrbook://abook.sqlite",
    })), {
      id: "vcard-uid",
      displayName: "Ada Example",
      email: "ada@example.com",
      emails: [
        { address: "ada@example.com" },
        { type: "work", address: "ada.work@example.com" },
      ],
      firstName: "Ada",
      lastName: "Example",
      phones: [
        { type: "work", number: "+48 111" },
        { type: "mobile", number: "+48 222" },
      ],
      addresses: [{
        type: "home",
        poBox: "PO 1",
        street2: "Apt 2",
        street: "Main St Floor 3",
        city: "Warsaw",
        region: "Mazovia",
        postalCode: "00-001",
        country: "Poland",
      }],
      organization: "Example Corp",
      title: "Engineer",
      note: "line one,line two",
      birthday: "--04-15",
      addressBook: "Personal",
      addressBookId: "jsaddrbook://abook.sqlite",
    });
  });

  it("reads the same fields from legacy flat cards", () => {
    const card = makeFlatCard({
      SecondEmail: "flat.second@example.com",
      HomePhone: "555-0100",
      CellularNumber: "555-0101",
      WorkAddress: "1 Main St",
      WorkCity: "Warsaw",
      WorkCountry: "Poland",
      Company: "Legacy Ltd",
      JobTitle: "Director",
      Notes: "legacy note",
      BirthYear: "1980",
      BirthMonth: "4",
      BirthDay: "5",
    });
    const details = plain(helpers.readContactFields(card));
    assert.deepEqual(details.emails, [
      { address: "flat@example.com" },
      { address: "flat.second@example.com" },
    ]);
    assert.deepEqual(details.phones, [
      { type: "home", number: "555-0100" },
      { type: "mobile", number: "555-0101" },
    ]);
    assert.deepEqual(details.addresses, [{
      type: "work",
      street: "1 Main St",
      city: "Warsaw",
      country: "Poland",
    }]);
    assert.equal(details.organization, "Legacy Ltd");
    assert.equal(details.title, "Director");
    assert.equal(details.note, "legacy note");
    assert.equal(details.birthday, "1980-04-05");
  });
});

describe("contact email addresses", () => {
  it("lists addresses in Thunderbird's order of preference", () => {
    const vCardProperties = new FakeVCardProperties([
      new FakeVCardPropertyEntry("email", {}, "text", "first-unranked@example.com"),
      new FakeVCardPropertyEntry("email", { pref: "1" }, "text", "primary@example.com"),
      new FakeVCardPropertyEntry("email", { type: ["internet", "HOME"] }, "text", "home@example.com"),
      new FakeVCardPropertyEntry("email", { pref: "2" }, "text", "second@example.com"),
      new FakeVCardPropertyEntry("email", {}, "text", " "),
    ]);
    const details = plain(helpers.readContactFields({ supportsVCard: true, vCardProperties }));
    assert.deepEqual(details.emails, [
      { address: "primary@example.com" },
      { address: "second@example.com" },
      { address: "first-unranked@example.com" },
      { type: "home", address: "home@example.com" },
    ]);
  });

  for (const pref of ["0", "2junk", "invalid"]) {
    it(`uses native ordering even for PREF=${pref}`, () => {
      const first = new FakeVCardPropertyEntry("email", { pref }, "text", "native-first@example.com");
      const second = new FakeVCardPropertyEntry("email", { pref: "1" }, "text", "second@example.com");
      const card = new FakeAddrBookCard({}, new FakeVCardProperties([first, second]));
      const details = helpers.readContactFields(card);
      assert.equal(details.email, "native-first@example.com");
      assert.deepEqual(plain(details.emails), [
        { address: "native-first@example.com" }, { address: "second@example.com" },
      ]);
    });
  }

  for (const primary of ["", " primary@example.com "]) {
    it(`preserves the native primary ${JSON.stringify(primary)} when formatting trims or omits it`, () => {
      const first = new FakeVCardPropertyEntry("email", { pref: "1" }, "text", primary);
      const second = new FakeVCardPropertyEntry("email", {}, "text", "second@example.com");
      const card = new FakeAddrBookCard({}, new FakeVCardProperties([first, second]));
      const details = helpers.readContactFields(card);
      assert.equal(details.email, primary);
      assert.deepEqual(plain(details.emails), [
        ...(primary ? [{ address: primary.trim() }] : []), { address: "second@example.com" },
      ]);
      assert.equal(card.primaryEmail, primary);
      assert.deepEqual(card.vCardProperties.getAllEntries("email"), [first, second]);
      assert.equal(first.value, primary);
      assert.deepEqual(first.params, { pref: "1" });
    });
  }

  it("reads every address of a card for searching", () => {
    assert.deepEqual(plain(helpers.getContactEmailAddresses({
      emailAddresses: ["primary@example.com", "", "third@example.com"],
      primaryEmail: "ignored@example.com",
    })), ["primary@example.com", "third@example.com"]);

    const legacy = makeFlatCard({ SecondEmail: "flat.second@example.com" });
    assert.deepEqual(plain(helpers.getContactEmailAddresses(legacy)), [
      "flat@example.com",
      "flat.second@example.com",
    ]);

    const throwing = {
      get emailAddresses() { throw new Error("not implemented"); },
      get primaryEmail() { throw new Error("vCard unavailable"); },
      getProperty(name, fallback) { return name === "PrimaryEmail" ? "only@example.com" : fallback; },
    };
    assert.deepEqual(plain(helpers.getContactEmailAddresses(throwing)), ["only@example.com"]);
  });
});
