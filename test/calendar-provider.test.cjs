"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { loadCalendarRuntime, plain } = require("./helpers/calendar-runtime.cjs");

const range = { startDate: "2026-09-25T00:00:00Z", endDate: "2026-10-10T00:00:00Z" };

describe("Calendar provider contract", () => {
  for (const queryAPI of ["array", "stream"]) {
    it(`reads only events and applies task completion filters through the ${queryAPI} API`, async () => {
      const runtime = loadCalendarRuntime();
      if (queryAPI === "stream") runtime.calendar.getItemsAsArray = undefined;
      const event = runtime.seedEvent({ id: "event" });
      runtime.seedTask({ id: "pending", isCompleted: false });
      runtime.seedTask({ id: "done", isCompleted: true });
      const events = await runtime.invoke("listEvents", { calendarId: runtime.calendar.id, ...range });
      assert.ok(Array.isArray(events), events.error);
      assert.deepEqual(plain(events.map(item => item.id)), [event.id]);
      for (const [completed, expected] of [[undefined, ["done", "pending"]], [false, ["pending"]], [true, ["done"]]]) {
        const tasks = await runtime.invoke("listTasks", { calendarId: runtime.calendar.id, completed });
        assert.ok(Array.isArray(tasks), tasks.error);
        assert.deepEqual(plain(tasks.map(item => item.id).sort()), expected);
      }
      const reads = runtime.calls.reads.filter(call => call.kind === "range");
      assert.ok(reads.every(call => call.count === 0), "zero means an unbounded provider query");
      assert.ok(reads.every(call => !(call.filter & runtime.Ci.calICalendar.ITEM_FILTER_CLASS_OCCURRENCES)),
        "recurrence expansion must remain bounded by the application");
    });

    it(`reports a disabled calendar instead of treating the native ${queryAPI} result as empty`, async () => {
      const runtime = loadCalendarRuntime({ disabled: true });
      const event = runtime.seedEvent();
      assert.equal(await runtime.calendar.getItem(event.id), event);
      assert.deepEqual(await runtime.calendar.getItemsAsArray(8, 0, null, null), []);
      if (queryAPI === "stream") runtime.calendar.getItemsAsArray = undefined;
      for (const tool of ["listEvents", "listTasks"]) {
        for (const args of [{ calendarId: runtime.calendar.id, ...(tool === "listEvents" ? range : {}) }, {}]) {
          const result = await runtime.invoke(tool, args);
          assert.match(result.error, /disabled/i, `${tool} must distinguish disabled from empty`);
          assert.match(result.error, /enable.*Thunderbird/i);
        }
      }
      const calendars = await runtime.invoke("listCalendars", {});
      assert.equal(calendars[0].disabled, true);
      assert.equal(runtime.calendar.getProperty("disabled"), true, "reads must not enable the calendar");
    });
  }

  it("skips disabled calendars when listing events and tasks", async () => {
    const runtime = loadCalendarRuntime({ disabled: true });
    runtime.seedEvent({ id: "hidden" });
    const enabled = loadCalendarRuntime();
    enabled.calendar.id = "enabled-calendar";
    enabled.seedEvent({ id: "visible" });
    enabled.seedTask({ id: "task" });
    runtime.cal.manager.getCalendars = () => [runtime.calendar, enabled.calendar];
    const events = await runtime.invoke("listEvents", range);
    assert.deepEqual(plain(events.map(item => item.id)), ["visible"]);
    const tasks = await runtime.invoke("listTasks", {});
    assert.deepEqual(plain(tasks.map(item => item.id)), ["task"]);
    assert.equal(runtime.calendar.getProperty("disabled"), true);
    const calendars = await runtime.invoke("listCalendars", {});
    assert.deepEqual(plain(calendars.map(item => item.disabled)), [true, false]);
  });
});
