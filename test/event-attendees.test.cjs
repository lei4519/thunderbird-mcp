"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { loadCalendarRuntime, plain } = require("./helpers/calendar-runtime.cjs");

const existingAttendee = { id: "mailto:old@example.com", participationStatus: "ACCEPTED", role: "REQ-PARTICIPANT" };

describe("Production event attendee serialization", () => {
  it("reduces organizer/attendee fields and includes participation status", () => {
    const runtime = loadCalendarRuntime();
    const item = runtime.makeEvent({
      organizer: { id: "mailto:boss@example.com", commonName: "Boss", role: "CHAIR" },
      attendees: [existingAttendee, null],
      invitedAttendee: { participationStatus: "DECLINED" },
    });
    const result = runtime.formatEvent(item, runtime.calendar);
    assert.deepEqual(plain(result.organizer), { id: "mailto:boss@example.com", commonName: "Boss" });
    assert.deepEqual(plain(result.attendees), [{ ...existingAttendee, commonName: "" }]);
    assert.equal(result.myParticipationStatus, "DECLINED");
    assert.equal(runtime.formatAttendee(null), null);
    assert.deepEqual(plain(runtime.formatAttendee({})), { id: "", commonName: "", participationStatus: "", role: "" });
    assert.equal(runtime.formatOrganizer(null), null);
  });

  it("degrades provider errors independently", () => {
    const runtime = loadCalendarRuntime();
    const item = runtime.makeEvent();
    Object.defineProperty(item, "organizer", { get() { throw new Error("provider failure"); } });
    item.getAttendees = () => { throw new Error("provider failure"); };
    runtime.cal.itip.getInvitedAttendee = () => { throw new Error("provider failure"); };
    const result = runtime.formatEvent(item, runtime.calendar);
    assert.equal(result.organizer, null);
    assert.deepEqual(plain(result.attendees), []);
    assert.equal(result.attendeeCount, 0);
    assert.equal(result.myParticipationStatus, "");
  });

  it("bounds attendees on every expanded occurrence and returns the full count", async () => {
    const runtime = loadCalendarRuntime();
    const attendees = Array.from({ length: 140 }, (_, index) => ({ id: `mailto:user${index}@example.com` }));
    runtime.seedSeries({ attendees });
    const result = await runtime.invoke("listEvents", {
      calendarId: "calendar-1", startDate: "2026-09-28", endDate: "2026-10-06",
    });
    assert.ok(Array.isArray(result), result.error);
    assert.equal(result.length, 2);
    for (const occurrence of result) {
      assert.equal(occurrence.attendees.length, 100);
      assert.equal(occurrence.attendeeCount, 140);
      assert.equal(occurrence.attendees[99].id, "mailto:user99@example.com");
      assert.equal(occurrence.isRecurring, true);
      assert.equal(occurrence.recurrence, "FREQ=WEEKLY");
      assert.ok(occurrence.recurrenceId);
    }
  });
});
