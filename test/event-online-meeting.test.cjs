"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { loadCalendarRuntime } = require("./helpers/calendar-runtime.cjs");

describe("formatEvent onlineMeetingURL mapping", () => {
  it("returns the Teams URL only for events that have one", () => {
    const runtime = loadCalendarRuntime();
    const event = runtime.makeEvent();
    assert.equal(runtime.formatEvent(event, runtime.calendar).onlineMeetingURL, null);
    event.setProperty("X-MICROSOFT-SKYPETEAMSMEETINGURL", "https://teams.example/join");
    assert.equal(runtime.formatEvent(event, runtime.calendar).onlineMeetingURL, "https://teams.example/join");
  });
});
