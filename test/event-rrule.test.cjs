"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { loadCalendarRuntime } = require("./helpers/calendar-runtime.cjs");

describe("Production recurrence extraction", () => {
  it("reads a parent's RRULE on occurrence proxies and skips EXDATE/RDATE", () => {
    const runtime = loadCalendarRuntime();
    const { master, occurrences } = runtime.seedSeries();
    master.recurrenceInfo.rules.unshift({ icalString: "EXDATE:20260928T100000Z\r\n" });
    assert.equal(runtime.extractRRuleFromItem(occurrences[0]), "FREQ=WEEKLY");
    master.recurrenceInfo.rules = [{ icalString: "RDATE:20260928T100000Z" }];
    assert.equal(runtime.extractRRuleFromItem(master), null);
  });

  it("returns null for missing recurrence and provider failures", () => {
    const runtime = loadCalendarRuntime();
    assert.equal(runtime.extractRRuleFromItem({}), null);
    const item = runtime.makeEvent({ recurrenceInfo: { getRecurrenceItems() { throw new Error("provider failure"); } } });
    assert.equal(runtime.extractRRuleFromItem(item), null);
  });
});
