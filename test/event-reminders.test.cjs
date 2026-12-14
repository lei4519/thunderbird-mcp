"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { loadCalendarRuntime, plain } = require("./helpers/calendar-runtime.cjs");

const range = { calendarId: "calendar-1", startDate: "2026-09-28", endDate: "2026-10-06" };

// Full provider records, deliberately outside the subset exposed by reminders.
function unmanagedAlarms(runtime) {
  const related = runtime.Ci.calIAlarm;
  return [
    runtime.makeAlarm({ related: related.ALARM_RELATED_END, seconds: -600 }),
    runtime.makeAlarm({ related: related.ALARM_RELATED_END, seconds: 300 }),
    runtime.makeAlarm({ related: related.ALARM_RELATED_ABSOLUTE, alarmDate: runtime.date("2026-09-28T09:00:00Z") }),
    runtime.makeAlarm({ seconds: 300 }),
    runtime.makeAlarm({ action: "EMAIL", seconds: -1800 }),
    runtime.makeAlarm({ action: "AUDIO", seconds: -1800 }),
    runtime.makeAlarm({ action: "X-PROVIDER-ACTION", seconds: -1800 }),
  ].map((alarm, index) => {
    alarm.description = `Provider description ${index}`;
    alarm.summary = `Provider summary ${index}`;
    alarm.setProperty("X-PROVIDER-DATA", `opaque-${index}`);
    alarm.setProperty("X-DEFAULT-ALARM", "TRUE");
    return alarm;
  });
}

describe("Production reminder listing and read failures", () => {
  it("lists inherited reminders and the separate reminders on an exception", async () => {
    const runtime = loadCalendarRuntime();
    const { master, occurrences } = runtime.seedSeries({ alarms: [runtime.makeAlarm()] });
    const exception = occurrences[1];
    exception.title = "Modified occurrence";
    exception.alarms = [runtime.makeAlarm({ seconds: -300 }), ...unmanagedAlarms(runtime)];
    master.recurrenceInfo.exceptions.push(exception);
    const before = await runtime.invoke("listEvents", range);
    assert.deepEqual(plain(before.map(event => event.reminders)), [[60], [5]]);
  });

  it("lists only managed stored alarms, rounding seconds without applying write caps", async () => {
    const runtime = loadCalendarRuntime();
    const alarms = [0, -0, -29, -30, -89, -90, -3600, -3600, -40321 * 60].map(seconds => runtime.makeAlarm({ seconds }));
    alarms[0].setProperty("X-DEFAULT-ALARM", "TRUE");
    runtime.seedEvent({ alarms: [...alarms, ...unmanagedAlarms(runtime)] });
    runtime.seedEvent({ id: "no-alarms" });
    const listed = await runtime.invoke("listEvents", range);
    assert.ok(Array.isArray(listed), listed.error);
    assert.deepEqual(plain(listed.find(event => event.id === "event-1").reminders), [40321, 60, 2, 1, 0]);
    assert.ok(Object.is(listed.find(event => event.id === "event-1").reminders.at(-1), 0));
    assert.deepEqual(plain(listed.find(event => event.id === "no-alarms").reminders), []);
    assert.equal(alarms[5].offset.inSeconds, -90);
  });

  it("contains an alarm-read failure to one listing row", async () => {
    const runtime = loadCalendarRuntime();
    const broken = runtime.seedEvent({ id: "broken" });
    broken.getAlarms = () => { throw new Error("provider getAlarms failure"); };
    runtime.seedEvent({ id: "healthy", alarms: [runtime.makeAlarm()] });
    const listed = await runtime.invoke("listEvents", range);
    assert.ok(Array.isArray(listed), listed.error);
    assert.equal(listed.length, 2);
    assert.deepEqual(plain(listed.find(event => event.id === "broken").reminders), []);
    assert.deepEqual(plain(listed.find(event => event.id === "healthy").reminders), [60]);
  });
});
