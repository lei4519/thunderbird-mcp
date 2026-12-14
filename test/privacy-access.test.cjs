"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { loadPrivacyRuntime } = require("./helpers/privacy-access.cjs");

describe("Access preferences use the same production parser in options and server", () => {
  for (const raw of ["{", "null", "{}", "true", '"account1"', "[1]", '["account1",false]', "[{}]", true, false, 0, 1, -1]) {
    it(`blocks invalid account and tool configuration (${typeof raw}): ${JSON.stringify(raw)}`, async () => {
      const runtime = loadPrivacyRuntime({ initial: {
        PREF_ALLOWED_ACCOUNTS: raw, PREF_DISABLED_TOOLS: raw,
      } });
      const accountConfig = await runtime.options.getAccountAccessConfig();
      assert.equal(accountConfig.mode, "error");
      assert.match(accountConfig.error, /blocked/i);
      for (const account of accountConfig.accounts) {
        assert.equal(account.allowed, false);
        assert.equal(runtime.isAccountAllowed(account.id), account.allowed);
      }
      const toolConfig = await runtime.options.getToolAccessConfig();
      assert.equal(toolConfig.mode, "error");
      assert.match(toolConfig.error, /blocked/i);
      for (const tool of toolConfig.tools) {
        assert.equal(tool.enabled, tool.undisableable);
        assert.equal(runtime.isToolEnabled(tool.name), tool.enabled);
      }
      assert.equal(runtime.writes.length, 0, "reading corrupt settings must not repair or clear them");
      assert.equal(runtime.values.get(runtime.prefNames.PREF_ALLOWED_ACCOUNTS), raw);
      assert.equal(runtime.values.get(runtime.prefNames.PREF_DISABLED_TOOLS), raw);
    });
  }

  it("blocks unreadable account and tool preferences in both APIs", async () => {
    const runtime = loadPrivacyRuntime({ unreadable: ["PREF_ALLOWED_ACCOUNTS", "PREF_DISABLED_TOOLS"] });
    const accounts = await runtime.options.getAccountAccessConfig();
    const tools = await runtime.options.getToolAccessConfig();
    assert.equal(accounts.mode, "error");
    assert.equal(tools.mode, "error");
    assert.ok(accounts.accounts.every(account => !account.allowed && !runtime.isAccountAllowed(account.id)));
    assert.ok(tools.tools.every(tool => tool.enabled === runtime.isToolEnabled(tool.name)));
    assert.equal(runtime.writes.length, 0);
  });

  for (const raw of [undefined, "", "[]"]) {
    it(`grants no accounts for ${String(raw)}`, async () => {
      const runtime = loadPrivacyRuntime({ initial: raw === undefined ? {} : {
        PREF_ALLOWED_ACCOUNTS: raw, PREF_DISABLED_TOOLS: raw,
      } });
      const accounts = await runtime.options.getAccountAccessConfig();
      const tools = await runtime.options.getToolAccessConfig();
      assert.equal(accounts.mode, "none");
      assert.equal(tools.mode, "all");
      assert.equal(tools.getMessagesLimit, 10);
      assert.ok(accounts.accounts.every(account => !account.allowed && !runtime.isAccountAllowed(account.id)));
      assert.ok(tools.tools.every(tool => tool.enabled && runtime.isToolEnabled(tool.name)));
      if (raw === undefined) {
        for (const name of ["PREF_ALLOWED_ACCOUNTS", "PREF_DISABLED_TOOLS"]) {
          assert.equal(runtime.Services.prefs.getPrefType(runtime.prefNames[name]), runtime.Ci.nsIPrefBranch.PREF_INVALID);
          assert.equal(runtime.values.has(runtime.prefNames[name]), false);
        }
        assert.equal(runtime.writes.length, 0, "missing access preferences retain defaults without writes");
      }
    });
  }

  it("matches explicit account grants and tool exclusions", async () => {
    const runtime = loadPrivacyRuntime({ initial: {
      PREF_ALLOWED_ACCOUNTS: '["account1"]',
      PREF_DISABLED_TOOLS: '["getMessage","getContact"]',
    } });
    const accounts = await runtime.options.getAccountAccessConfig();
    const tools = await runtime.options.getToolAccessConfig();
    assert.equal(accounts.mode, "restricted");
    assert.equal(tools.mode, "restricted");
    assert.equal(runtime.isAccountAllowed("account1"), true);
    assert.equal(runtime.isAccountAllowed("account2"), false);
    for (const account of accounts.accounts) {
      assert.equal(account.allowed, runtime.isAccountAllowed(account.id));
    }
    for (const tool of tools.tools) {
      assert.equal(tool.enabled, runtime.isToolEnabled(tool.name));
    }
    assert.equal(runtime.isToolEnabled("getMessage"), false);
    assert.equal(runtime.isToolEnabled("getContact"), false);
    assert.equal(runtime.isToolEnabled("listCalendars"), true);
  });

  it("shows the internal all-tools sentinel as blocked in options too", async () => {
    const runtime = loadPrivacyRuntime({ initial: { PREF_DISABLED_TOOLS: '["__all__"]' } });
    const config = await runtime.options.getToolAccessConfig();
    assert.equal(config.mode, "error");
    assert.ok(config.tools.every(tool => tool.enabled === runtime.isToolEnabled(tool.name)));
    assert.ok(config.tools.some(tool => !tool.enabled));
  });

  it("repairs corrupt preferences only through explicit valid selections", async () => {
    const runtime = loadPrivacyRuntime({ initial: {
      PREF_ALLOWED_ACCOUNTS: "{", PREF_DISABLED_TOOLS: "{",
    } });
    assert.ok((await runtime.options.setAccountAccess([false])).error);
    assert.ok((await runtime.options.setToolAccess([false])).error);
    assert.equal(runtime.writes.length, 0);
    assert.equal((await runtime.options.setAccountAccess(["account1"])).success, true);
    const { revision } = await runtime.options.getToolAccessConfig();
    assert.equal((await runtime.options.setToolAccess(["getMessage"], undefined, revision)).success, true);
    assert.equal((await runtime.options.getAccountAccessConfig()).mode, "restricted");
    assert.equal((await runtime.options.getToolAccessConfig()).mode, "restricted");
    assert.equal(runtime.isAccountAllowed("account2"), false);
    assert.equal(runtime.isToolEnabled("getMessage"), false);
  });
});

describe("Calendar and address-book access at the production tool dispatcher", () => {
  const directArgs = {
    calendarId: "private-calendar", eventId: "private-event", taskId: "private-task",
    addressBookId: "private-book", contactId: "private-contact", query: "contact",
  };

  for (const raw of ['["account1"]', '["account1","account2"]', "{", '["account1",null]']) {
    it(`blocks every resource tool before its handler runs with restriction ${raw}`, async () => {
      const runtime = loadPrivacyRuntime({ initial: { PREF_ALLOWED_ACCOUNTS: raw } });
      const resources = runtime.tools.filter(tool => ["calendar", "contacts"].includes(tool.group));
      for (const name of ["listCalendars", "getContact", "listTasks", "listEvents", "searchContacts"]) {
        assert.ok(resources.some(tool => tool.name === name), `Missing resource tool coverage: ${name}`);
      }
      for (const tool of resources) {
        const result = await runtime.callTool(tool.name, directArgs);
        assert.match(result.error, /Account restrictions block/, tool.name);
        assert.match(result.error, tool.group === "calendar" ? /Allow all calendars/ : /Allow all address books/);
      }
      assert.equal(runtime.calls.length, 0, "no listing, direct lookup or write may reach a handler");
    });
  }

  for (const scope of ["grant", "tool"]) {
    it(`withholds pending events after revoking the calendar ${scope}`, async () => {
      const runtime = loadPrivacyRuntime({ initial: { PREF_ALLOW_ALL_CALENDARS: true } });
      let complete;
      runtime.handlerResults.set("listEvents", new Promise(resolve => { complete = resolve; }));
      const pending = runtime.callTool("listEvents", {});
      assert.equal(runtime.calls.length, 1);
      if (scope === "grant") {
        await runtime.options.setPrivacySettings(false, false, false);
      } else {
        const { revision } = await runtime.options.getToolAccessConfig();
        const saved = await runtime.options.setToolAccess(["listEvents"], undefined, revision);
        assert.equal(saved.success, true);
      }
      complete([{ title: "private event" }]);
      const result = await pending;
      assert.match(result.error, scope === "grant" ? /Allow all calendars/ : /disabled/);
      assert.doesNotMatch(JSON.stringify(result), /private event/);
    });
  }

  for (const group of ["calendar", "contacts"]) {
    it(`allows only ${group} after its options checkbox is enabled`, async () => {
      const runtime = loadPrivacyRuntime({ initial: { PREF_ALLOWED_ACCOUNTS: '["account1"]' } });
      await runtime.options.setPrivacySettings(false, group === "calendar", group === "contacts");
      const resources = runtime.tools.filter(tool => ["calendar", "contacts"].includes(tool.group));
      for (const tool of resources) {
        const result = await runtime.callTool(tool.name, directArgs);
        if (tool.group === group) assert.equal(result.handled, tool.name);
        else assert.match(result.error, /Account restrictions block/);
      }
      assert.equal(runtime.calls.length, resources.filter(tool => tool.group === group).length);
      assert.ok(runtime.calls.some(call => call.args.includes(
        group === "calendar" ? directArgs.calendarId : directArgs.contactId
      )), "direct resource IDs reach handlers only after the grant");
    });
  }

  for (const raw of [undefined, "", "[]"]) {
    it(`blocks all resource tools without opt-in: ${String(raw)}`, async () => {
      const runtime = loadPrivacyRuntime({ initial: raw === undefined ? {} : { PREF_ALLOWED_ACCOUNTS: raw } });
      const resources = runtime.tools.filter(tool => ["calendar", "contacts"].includes(tool.group));
      for (const tool of resources) {
        assert.match((await runtime.callTool(tool.name, directArgs)).error, /Account restrictions block/);
      }
      assert.equal(runtime.calls.length, 0);
    });
  }

  it("fails closed when resource grants or account configuration cannot be read", async () => {
    for (const unreadable of [
      ["PREF_ALLOWED_ACCOUNTS"],
      ["PREF_ALLOW_ALL_CALENDARS", "PREF_ALLOW_ALL_ADDRESS_BOOKS"],
    ]) {
      const runtime = loadPrivacyRuntime({
        initial: { PREF_ALLOWED_ACCOUNTS: '["account1"]' }, unreadable,
      });
      const resources = runtime.tools.filter(tool => ["calendar", "contacts"].includes(tool.group));
      for (const tool of resources) {
        assert.match((await runtime.callTool(tool.name, directArgs)).error, /Account restrictions block/);
      }
      assert.equal(runtime.calls.length, 0);
    }
  });
});

describe("Options-only privacy preferences", () => {
  const preferenceNames = [
    "PREF_ALLOW_ENCRYPTED_MESSAGES", "PREF_ALLOW_ALL_CALENDARS", "PREF_ALLOW_ALL_ADDRESS_BOOKS",
  ];

  it("defaults every opt-in to false, including unreadable preferences", async () => {
    for (const unreadable of [[], preferenceNames]) {
      const runtime = loadPrivacyRuntime({ unreadable });
      const settings = await runtime.options.getPrivacySettings();
      assert.deepEqual(JSON.parse(JSON.stringify(settings)), {
        allowEncryptedMessages: false, allowAllCalendars: false, allowAllAddressBooks: false,
      });
      for (const name of preferenceNames) {
        assert.equal(runtime.isPrivacyOptInEnabled(runtime.prefNames[name]), false);
      }
      assert.equal(runtime.writes.length, 0);
    }
  });

  it("persists explicit booleans and supports revoking each opt-in", async () => {
    const runtime = loadPrivacyRuntime();
    assert.equal((await runtime.options.setPrivacySettings(true, true, true)).success, true);
    assert.ok(Object.values(await runtime.options.getPrivacySettings()).every(value => value === true));
    for (const name of preferenceNames) {
      assert.equal(runtime.values.get(runtime.prefNames[name]), true);
    }
    assert.equal((await runtime.options.setPrivacySettings(false, false, false)).success, true);
    assert.ok(Object.values(await runtime.options.getPrivacySettings()).every(value => value === false));
    assert.equal(runtime.writes.length, 6);
    assert.ok(runtime.tools.every(tool => !/PrivacySettings/.test(tool.name)), "MCP tools cannot grant privacy permissions");
  });

  it("rejects non-booleans without partially changing settings", async () => {
    const runtime = loadPrivacyRuntime();
    for (const invalid of [undefined, null, "true", 1, {}, []]) {
      for (let index = 0; index < 3; index++) {
        const args = [true, true, true];
        args[index] = invalid;
        assert.match((await runtime.options.setPrivacySettings(...args)).error, /booleans/);
      }
    }
    assert.equal(runtime.writes.length, 0);
  });
});

describe("Text returned by the production dispatcher", () => {
  it("strips every tag, bidi embedding/override/isolate, and selected invisible character", () => {
    const runtime = loadPrivacyRuntime();
    const ranges = [
      [0xE0000, 0xE007F], [0x202A, 0x202E], [0x2066, 0x2069],
      [0x200B, 0x200B], [0x2060, 0x2060], [0xFEFF, 0xFEFF],
    ];
    for (const [first, last] of ranges) {
      for (let point = first; point <= last; point++) {
        const input = `A${String.fromCodePoint(point)}B`;
        assert.equal(runtime.stripInvisibleCharacters(input), "AB", `U+${point.toString(16).toUpperCase()}`);
        assert.equal(runtime.sanitizeToolResultText({ body: input }).body, "AB");
      }
    }
  });

  it("keeps ZWJ, ZWNJ, emoji sequences, and normal script text", () => {
    const runtime = loadPrivacyRuntime();
    const text = "A\u200CB\u200DC 👩‍👩‍👧‍👦 می‌خواهم";
    assert.equal(runtime.stripInvisibleCharacters(text), text);
    assert.equal(runtime.sanitizeToolResultText({ subject: text }).subject, text);
  });

  it("cleans nested bodies, previews, subjects, and names while preserving JSON shape and identifiers", async () => {
    const runtime = loadPrivacyRuntime();
    const hidden = "vis\u202Eible\u200B\u{E0061}";
    const original = {
      messages: [{
        id: hidden, messageId: hidden, folderPath: hidden, url: hidden,
        subject: hidden, author: hidden, recipients: hidden, ccList: hidden,
        body: hidden, bodyIsHtml: false, preview: hidden,
        attachments: [{ name: hidden, contentId: hidden, partName: hidden, base64: hidden }],
      }],
      contacts: [{ name: hidden, displayName: hidden, firstName: hidden, lastName: hidden,
        title: hidden, description: hidden, note: hidden, organization: hidden, addressBook: hidden }],
      message: hidden, error: hidden, count: 1, empty: null, active: true,
    };
    const expected = JSON.parse(JSON.stringify(original));
    runtime.handlerResults.set("getMessages", original);
    const result = await runtime.callTool("getMessages", { messages: [] });
    const clean = JSON.parse(JSON.stringify(result));
    for (const key of ["subject", "author", "recipients", "ccList", "body", "preview"]) {
      expected.messages[0][key] = "visible";
    }
    expected.messages[0].attachments[0].name = "visible";
    for (const key of Object.keys(expected.contacts[0])) expected.contacts[0][key] = "visible";
    expected.message = "visible";
    expected.error = "visible";
    assert.deepEqual(clean, expected);
  });

  it("preserves explicit HTML and raw source while cleaning surrounding display text", async () => {
    const runtime = loadPrivacyRuntime();
    const raw = "Subject: A\u200BB\r\n\r\nraw\u202Econtent";
    const html = "<p>raw\u200Bhtml\u{E0061}</p>";
    runtime.handlerResults.set("getMessage", {
      subject: "A\u200BB", body: html, bodyIsHtml: true, rawSource: raw,
      attachments: [{ name: "f\u2060ile", url: "cid:x\u2060y" }],
    });
    const result = await runtime.callTool("getMessage", {});
    assert.equal(result.subject, "AB");
    assert.equal(result.body, html);
    assert.equal(result.rawSource, raw);
    assert.equal(result.attachments[0].name, "file");
    assert.equal(result.attachments[0].url, "cid:x\u2060y");
  });

  for (const field of ["rawSource", "body"]) {
    it(`cleans nested object entries keyed ${field} beside a truthy bodyIsHtml object`, () => {
      const runtime = loadPrivacyRuntime();
      const hidden = "nest\u202Eed\u200B";
      const cleaned = "nested";
      const raw = `Subject: ${hidden}\r\n\r\n${hidden}`;
      const html = `<p>${hidden}</p>`;
      const result = runtime.sanitizeToolResultText({
        entries: {
          [field]: { subject: hidden, preview: hidden, rawSource: raw, body: html, bodyIsHtml: true },
          bodyIsHtml: { subject: hidden },
        },
      });
      assert.deepEqual(result, {
        entries: {
          [field]: { subject: cleaned, preview: cleaned, rawSource: raw, body: html, bodyIsHtml: true },
          bodyIsHtml: { subject: cleaned },
        },
      });
    });
  }

  it("cleans calendar/account/folder names, category lists, and columnar names while preserving paths", async () => {
    const runtime = loadPrivacyRuntime({ initial: { PREF_ALLOW_ALL_CALENDARS: true } });
    const hidden = "na\u202Eme\u{E0041}";
    const names = runtime.sanitizeToolResultText({ calendarName: hidden, accountName: hidden, folder: hidden });
    assert.deepEqual(JSON.parse(JSON.stringify(names)), { calendarName: "name", accountName: "name", folder: "name" });
    runtime.handlerResults.set("listFolders", { columns: ["name", "path", "accountId"], rows: [[hidden, hidden, hidden]] });
    const result = await runtime.callTool("listFolders", { format: "table" });
    assert.deepEqual(JSON.parse(JSON.stringify(result.rows)), [["name", hidden, hidden]]);
    runtime.handlerResults.set("listCategories", [hidden]);
    assert.deepEqual(JSON.parse(JSON.stringify(await runtime.callTool("listCategories", {}))), ["name"]);
  });

  it("retains non-enumerable metadata used for extra MCP content blocks", async () => {
    const runtime = loadPrivacyRuntime();
    const metadataKey = Symbol("extraMcpContent");
    const blocks = [{ type: "image", data: "aW1hZ2U=", mimeType: "image/png" }];
    const message = { subject: "A\u200BB", body: "C\u2060D", bodyIsHtml: false };
    Object.defineProperty(message, metadataKey, { value: blocks, enumerable: false });
    runtime.handlerResults.set("getMessage", message);
    const result = await runtime.callTool("getMessage", {});
    assert.equal(result.subject, "AB");
    assert.equal(result.body, "CD");
    assert.equal(result[metadataKey], blocks);
    assert.equal(Object.getOwnPropertyDescriptor(result, metadataKey).enumerable, false);
    assert.equal(JSON.stringify(result).includes("aW1hZ2U="), false);
  });
});
