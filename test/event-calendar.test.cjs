"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { loadCalendarRuntime } = require("./helpers/calendar-runtime.cjs");

describe("Calendar access restrictions", () => {
  const requests = [
    ["listCalendars", {}], ["listCategories", {}],
    ["listEvents", { calendarId: "calendar-1", startDate: "2026-09-28" }],
    ["listTasks", { calendarId: "calendar-1" }],
    ["refreshCalendar", { calendarId: "calendar-1" }],
  ];

  for (const allowedAccounts of [["account-1"], "{"]) {
    it(`requires calendar opt-in before lookup under ${JSON.stringify(allowedAccounts)}`, async () => {
      const runtime = loadCalendarRuntime({ allowedAccounts, allowAllCalendars: false });
      for (const [name, args] of requests) {
        const result = await runtime.invoke(name, { ...args });
        assert.match(result.error, /Allow all calendars/, name);
      }
      assert.equal(runtime.calls.reads.length, 0);
    });
  }

  it("lists calendars and categories after opt-in", async () => {
    const runtime = loadCalendarRuntime({ allowedAccounts: ["account-1"], allowAllCalendars: true });
    const calendars = await runtime.invoke("listCalendars", {});
    assert.deepEqual(Array.from(calendars, row => row.id), [runtime.calendar.id]);
    assert.deepEqual(Array.from(await runtime.invoke("listCategories", {})), ["Personal", "Work"]);
  });
});
