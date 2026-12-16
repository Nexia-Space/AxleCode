// @effect-diagnostics globalDate:off
import { describe, expect, it } from "vite-plus/test";

import {
  applyRunHoursTopup,
  emptyRunHoursRecord,
  heartbeatRunHoursSession,
  nextMonthStartMs,
  periodMonthUtc,
  reconcileRunHoursIdle,
  resetRunHoursPeriod,
  runHoursSummary,
  startRunHoursSession,
  stopRunHoursSession,
  type RunHoursRecord,
} from "./runHours.ts";

const HOUR_MS = 3_600_000;
const MINUTE_MS = 60_000;
const NOW = Date.UTC(2026, 10, 15, 12, 0, 0);

function record(overrides: Partial<RunHoursRecord> = {}): RunHoursRecord {
  return {
    periodMonth: "2026-11",
    usedMs: 0,
    extraMs: 0,
    activeSession: null,
    ...overrides,
  };
}

describe("run-hours accounting", () => {
  it("derives UTC periods and the next monthly reset instant", () => {
    expect(periodMonthUtc(NOW)).toBe("2026-11");
    expect(periodMonthUtc(Date.UTC(2026, 11, 31, 23, 59))).toBe("2026-12");
    expect(new Date(nextMonthStartMs(NOW)).toISOString()).toBe("2026-12-01T00:00:00.000Z");
    expect(new Date(nextMonthStartMs(Date.UTC(2026, 11, 15))).toISOString()).toBe(
      "2027-01-01T00:00:00.000Z",
    );
  });

  it("resets only the included usage when the UTC month rolls over", () => {
    const current = record({ usedMs: 10 * HOUR_MS, extraMs: 5 * HOUR_MS });
    expect(resetRunHoursPeriod(current, NOW)).toBe(current);
    const next = resetRunHoursPeriod(current, Date.UTC(2026, 11, 1, 0, 0, 1));
    expect(next).toEqual({
      periodMonth: "2026-12",
      usedMs: 0,
      extraMs: 5 * HOUR_MS,
      activeSession: null,
    });
    expect(emptyRunHoursRecord(NOW)).toEqual({
      periodMonth: "2026-11",
      usedMs: 0,
      extraMs: 0,
      activeSession: null,
    });
  });

  it("summarizes remaining hours and warns at 80% used", () => {
    const under = runHoursSummary(record({ usedMs: 47 * HOUR_MS }), {
      monthlyRunHours: 60,
      nowMs: NOW,
      topupPricePerHourUsd: 0.5,
    });
    expect(under).toMatchObject({
      includedHours: 60,
      usedHours: 47,
      remainingHours: 13,
      extraHours: 0,
      warning: false,
      exhausted: false,
      resetsAt: "2026-12-01T00:00:00.000Z",
      topupPricePerHourUsd: 0.5,
      activeSession: null,
    });
    const warning = runHoursSummary(record({ usedMs: 48 * HOUR_MS }), {
      monthlyRunHours: 60,
      nowMs: NOW,
    });
    expect(warning.warning).toBe(true);
    expect(warning).not.toHaveProperty("topupPricePerHourUsd");
    const exhausted = runHoursSummary(record({ usedMs: 60 * HOUR_MS }), {
      monthlyRunHours: 60,
      nowMs: NOW,
    });
    expect(exhausted).toMatchObject({
      usedHours: 60,
      remainingHours: 0,
      warning: false,
      exhausted: true,
    });
  });

  it("reports active sessions with an idle auto-stop deadline", () => {
    const activeAt = NOW - 3 * MINUTE_MS;
    const summary = runHoursSummary(
      record({
        activeSession: {
          sessionId: "session-1",
          startedAtMs: NOW - 10 * MINUTE_MS,
          lastActivityAtMs: activeAt,
        },
      }),
      { monthlyRunHours: 60, nowMs: NOW },
    );
    expect(summary.activeSession).toEqual({
      sessionId: "session-1",
      startedAt: new Date(NOW - 10 * MINUTE_MS).toISOString(),
      lastActivityAt: new Date(activeAt).toISOString(),
      expiresAt: new Date(activeAt + 10 * MINUTE_MS).toISOString(),
    });
  });

  it("starts one session at a time and requires remaining hours", () => {
    const started = startRunHoursSession(record(), {
      sessionId: "session-1",
      monthlyRunHours: 60,
      nowMs: NOW,
    });
    expect(started.error).toBeUndefined();
    expect(started.record.activeSession).toEqual({
      sessionId: "session-1",
      startedAtMs: NOW,
      lastActivityAtMs: NOW,
    });
    expect(started.summary.activeSession?.expiresAt).toBe(
      new Date(NOW + 10 * MINUTE_MS).toISOString(),
    );

    const alreadyActive = startRunHoursSession(started.record, {
      sessionId: "session-2",
      monthlyRunHours: 60,
      nowMs: NOW + MINUTE_MS,
    });
    expect(alreadyActive.error).toBe("run_session_active");
    expect(alreadyActive.record.activeSession?.sessionId).toBe("session-1");

    const exhausted = startRunHoursSession(record({ usedMs: 60 * HOUR_MS }), {
      sessionId: "session-2",
      monthlyRunHours: 60,
      nowMs: NOW,
    });
    expect(exhausted.error).toBe("run_hours_exhausted");
    expect(exhausted.record.activeSession).toBeNull();
  });

  it("auto-stops and bills ten idle minutes when a new session starts after inactivity", () => {
    const stale = record({
      activeSession: {
        sessionId: "old-session",
        startedAtMs: NOW - 30 * MINUTE_MS,
        lastActivityAtMs: NOW - 20 * MINUTE_MS,
      },
    });
    const started = startRunHoursSession(stale, {
      sessionId: "session-2",
      monthlyRunHours: 60,
      nowMs: NOW,
    });
    expect(started.error).toBeUndefined();
    expect(started.record.usedMs).toBe(10 * MINUTE_MS);
    expect(started.record.activeSession?.sessionId).toBe("session-2");
    expect(started.summary.usedHours).toBeCloseTo(0.1667, 4);
  });

  it("heartbeats bill elapsed time and advance the activity marker", () => {
    const before = record({
      activeSession: {
        sessionId: "session-1",
        startedAtMs: NOW - 10 * MINUTE_MS,
        lastActivityAtMs: NOW - 8 * MINUTE_MS,
      },
    });
    const beat = heartbeatRunHoursSession(before, {
      sessionId: "session-1",
      monthlyRunHours: 60,
      nowMs: NOW,
    });
    expect(beat.error).toBeUndefined();
    expect(beat.record.usedMs).toBe(8 * MINUTE_MS);
    expect(beat.record.activeSession?.lastActivityAtMs).toBe(NOW);
    expect(beat.summary.usedHours).toBe(0.1333);
    expect(beat.summary.remainingHours).toBe(59.8667);

    const missing = heartbeatRunHoursSession(beat.record, {
      sessionId: "other",
      monthlyRunHours: 60,
      nowMs: NOW + MINUTE_MS,
    });
    expect(missing.error).toBe("run_session_not_found");
  });

  it("stops an idle session on reconciliation without advancing activity", () => {
    const stale = record({
      activeSession: {
        sessionId: "session-1",
        startedAtMs: NOW - 60 * MINUTE_MS,
        lastActivityAtMs: NOW - 25 * MINUTE_MS,
      },
    });
    const reconciled = reconcileRunHoursIdle(stale, { monthlyRunHours: 60, nowMs: NOW });
    expect(reconciled.changed).toBe(true);
    expect(reconciled.record.activeSession).toBeNull();
    expect(reconciled.record.usedMs).toBe(10 * MINUTE_MS);

    const beforeDeadline = reconcileRunHoursIdle(
      record({
        activeSession: {
          sessionId: "session-1",
          startedAtMs: NOW - 5 * MINUTE_MS,
          lastActivityAtMs: NOW - 5 * MINUTE_MS,
        },
      }),
      { monthlyRunHours: 60, nowMs: NOW },
    );
    expect(beforeDeadline.changed).toBe(false);
    expect(beforeDeadline.record.activeSession?.sessionId).toBe("session-1");

    const inactive = reconcileRunHoursIdle(
      record({
        periodMonth: "2026-10",
        usedMs: 50 * HOUR_MS,
        extraMs: 2 * HOUR_MS,
      }),
      { monthlyRunHours: 60, nowMs: NOW },
    );
    expect(inactive.changed).toBe(true);
    expect(inactive.record).toMatchObject({
      periodMonth: "2026-11",
      usedMs: 0,
      extraMs: 2 * HOUR_MS,
    });
  });

  it("stops a heartbeat after the idle timeout at the auto-stop boundary", () => {
    const stale = record({
      activeSession: {
        sessionId: "session-1",
        startedAtMs: NOW - 30 * MINUTE_MS,
        lastActivityAtMs: NOW - 20 * MINUTE_MS,
      },
    });
    const beat = heartbeatRunHoursSession(stale, {
      sessionId: "session-1",
      monthlyRunHours: 60,
      nowMs: NOW,
    });
    expect(beat.error).toBe("run_session_not_found");
    expect(beat.record.activeSession).toBeNull();
    expect(beat.record.usedMs).toBe(10 * MINUTE_MS);
  });

  it("clamps heartbeat billing to the cap and clears the session when exhausted", () => {
    const nearCap = record({
      usedMs: 55 * MINUTE_MS,
      activeSession: {
        sessionId: "session-1",
        startedAtMs: NOW - 20 * MINUTE_MS,
        lastActivityAtMs: NOW - 8 * MINUTE_MS,
      },
    });
    const beat = heartbeatRunHoursSession(nearCap, {
      sessionId: "session-1",
      monthlyRunHours: 1,
      nowMs: NOW,
    });
    expect(beat.error).toBe("run_hours_exhausted");
    expect(beat.record.usedMs).toBe(HOUR_MS);
    expect(beat.record.activeSession).toBeNull();
    expect(beat.summary.exhausted).toBe(true);
    expect(beat.summary.remainingHours).toBe(0);
  });

  it("draws overflow from purchased extra hours after the included allowance", () => {
    const overflow = record({
      usedMs: 60 * HOUR_MS - 5 * MINUTE_MS,
      extraMs: 10 * HOUR_MS,
      activeSession: {
        sessionId: "session-1",
        startedAtMs: NOW - 30 * MINUTE_MS,
        lastActivityAtMs: NOW - 8 * MINUTE_MS,
      },
    });
    const beat = heartbeatRunHoursSession(overflow, {
      sessionId: "session-1",
      monthlyRunHours: 60,
      nowMs: NOW,
    });
    // Eight minutes elapsed: five use the remaining included time, three drain extra hours.
    expect(beat.error).toBeUndefined();
    expect(beat.record.usedMs).toBe(60 * HOUR_MS + 3 * MINUTE_MS);
    expect(beat.record.extraMs).toBe(10 * HOUR_MS - 3 * MINUTE_MS);
    expect(beat.summary).toMatchObject({
      includedHours: 60,
      usedHours: 60.05,
      extraHours: 9.95,
      remainingHours: 9.95,
      exhausted: false,
      warning: true,
    });
  });

  it("bills elapsed time on stop and is idempotent after an auto-stop", () => {
    const active = record({
      activeSession: {
        sessionId: "session-1",
        startedAtMs: NOW - 10 * MINUTE_MS,
        lastActivityAtMs: NOW - 4 * MINUTE_MS,
      },
    });
    const stopped = stopRunHoursSession(active, {
      sessionId: "session-1",
      monthlyRunHours: 60,
      nowMs: NOW,
    });
    expect(stopped.error).toBeUndefined();
    expect(stopped.record.activeSession).toBeNull();
    expect(stopped.record.usedMs).toBe(4 * MINUTE_MS);

    const again = stopRunHoursSession(stopped.record, {
      sessionId: "session-1",
      monthlyRunHours: 60,
      nowMs: NOW + MINUTE_MS,
    });
    expect(again.error).toBeUndefined();
    expect(again.record.usedMs).toBe(4 * MINUTE_MS);

    const wrongSession = stopRunHoursSession(active, {
      sessionId: "other",
      monthlyRunHours: 60,
      nowMs: NOW,
    });
    expect(wrongSession.error).toBe("run_session_not_found");

    const idleStopped = stopRunHoursSession(
      record({
        activeSession: {
          sessionId: "session-1",
          startedAtMs: NOW - 40 * MINUTE_MS,
          lastActivityAtMs: NOW - 30 * MINUTE_MS,
        },
      }),
      { sessionId: "session-1", monthlyRunHours: 60, nowMs: NOW },
    );
    expect(idleStopped.error).toBeUndefined();
    expect(idleStopped.record.usedMs).toBe(10 * MINUTE_MS);
    expect(idleStopped.record.activeSession).toBeNull();
  });

  it("adds purchased extra hours across periods without resetting them", () => {
    const existing = record({ usedMs: 20 * HOUR_MS, extraMs: 2 * HOUR_MS });
    const topped = applyRunHoursTopup(existing, {
      hours: 10,
      nowMs: NOW,
      monthlyRunHours: 60,
    });
    expect(topped.record.extraMs).toBe(12 * HOUR_MS);
    expect(topped.summary).toMatchObject({
      includedHours: 60,
      usedHours: 20,
      extraHours: 12,
      remainingHours: 52,
    });
    expect(topped.summary).not.toHaveProperty("topupPricePerHourUsd");

    const newPeriod = applyRunHoursTopup(record({ periodMonth: "2026-10", usedMs: 60 * HOUR_MS }), {
      hours: 1,
      nowMs: NOW,
    });
    expect(newPeriod.record).toEqual({
      periodMonth: "2026-11",
      usedMs: 0,
      extraMs: HOUR_MS,
      activeSession: null,
    });
    expect(newPeriod.summary.remainingHours).toBe(1);
  });
});
