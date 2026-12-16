// @effect-diagnostics globalDate:off
import {
  RUN_HOURS_WARNING_RATIO,
  RUN_MACHINE_IDLE_TIMEOUT_MINUTES,
  type CloudRunHoursSummary,
  type CloudRunSession,
} from "@axle/contracts";

/** Persisted run-hours ledger for one user (stored per UTC calendar month). */
export interface RunSessionRecord {
  readonly sessionId: string;
  readonly startedAtMs: number;
  readonly lastActivityAtMs: number;
}

export interface RunHoursRecord {
  /** UTC month (`YYYY-MM`) the included allowance belongs to. */
  readonly periodMonth: string;
  /** Total milliseconds of run time billed this month (included + purchase extra). */
  readonly usedMs: number;
  /** Remaining purchased extra run time (carries over across months). */
  readonly extraMs: number;
  readonly activeSession: RunSessionRecord | null;
}

export interface RunHoursOutcome {
  readonly record: RunHoursRecord;
  readonly summary: CloudRunHoursSummary;
  readonly error?: "run_session_active" | "run_session_not_found" | "run_hours_exhausted";
}

const MS_PER_HOUR = 3_600_000;
const MS_PER_MINUTE = 60_000;
const IDLE_TIMEOUT_MS = RUN_MACHINE_IDLE_TIMEOUT_MINUTES * MS_PER_MINUTE;

export function periodMonthUtc(nowMs: number): string {
  const date = new Date(nowMs);
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, "0")}`;
}

export function nextMonthStartMs(nowMs: number): number {
  const date = new Date(nowMs);
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1, 0, 0, 0, 0);
}

function capMs(monthlyRunHours: number): number {
  return Math.max(0, monthlyRunHours) * MS_PER_HOUR;
}

export function emptyRunHoursRecord(nowMs: number): RunHoursRecord {
  return {
    periodMonth: periodMonthUtc(nowMs),
    usedMs: 0,
    extraMs: 0,
    activeSession: null,
  };
}

/** Rolls the included allowance over on the first instant of each UTC month. */
export function resetRunHoursPeriod(record: RunHoursRecord, nowMs: number): RunHoursRecord {
  const periodMonth = periodMonthUtc(nowMs);
  if (record.periodMonth === periodMonth) return record;
  return { ...record, periodMonth, usedMs: 0 };
}

function remainingMs(record: RunHoursRecord, monthlyRunHours: number): number {
  const includedRemaining = Math.max(0, capMs(monthlyRunHours) - record.usedMs);
  return includedRemaining + Math.max(0, record.extraMs);
}

/**
 * Bills up to `requestedMs` of run time. Included hours are consumed first;
 * anything beyond the included allowance draws down purchased extra hours.
 * Returns the billed duration, which is clamped to what is still available.
 */
function billUsage(
  record: RunHoursRecord,
  requestedMs: number,
  monthlyRunHours: number,
): { record: RunHoursRecord; billedMs: number } {
  const available = remainingMs(record, monthlyRunHours);
  const billedMs = Math.max(0, Math.min(requestedMs, available));
  if (billedMs === 0) return { record, billedMs };
  const cap = capMs(monthlyRunHours);
  const includedRemainingBefore = Math.max(0, cap - record.usedMs);
  const overflowMs = Math.max(0, billedMs - includedRemainingBefore);
  return {
    record: {
      ...record,
      usedMs: record.usedMs + billedMs,
      extraMs: Math.max(0, record.extraMs - overflowMs),
    },
    billedMs,
  };
}

function hours(ms: number): number {
  return Math.round((ms / MS_PER_HOUR) * 10_000) / 10_000;
}

function sessionView(session: RunSessionRecord): CloudRunSession {
  return {
    sessionId: session.sessionId,
    startedAt: new Date(session.startedAtMs).toISOString(),
    lastActivityAt: new Date(session.lastActivityAtMs).toISOString(),
    expiresAt: new Date(session.lastActivityAtMs + IDLE_TIMEOUT_MS).toISOString(),
  };
}

export function runHoursSummary(
  record: RunHoursRecord,
  input: {
    readonly monthlyRunHours: number;
    readonly nowMs: number;
    readonly topupPricePerHourUsd?: number;
  },
): CloudRunHoursSummary {
  const cap = capMs(input.monthlyRunHours);
  const includedRemaining = Math.max(0, cap - record.usedMs);
  const extraRemaining = Math.max(0, record.extraMs);
  const remaining = includedRemaining + extraRemaining;
  const extraConsumed = Math.max(0, record.usedMs - cap);
  const totalGranted = cap + extraRemaining + extraConsumed;
  const exhausted = remaining <= 0;
  // Compare the used fraction directly: `total * (1 - 0.8)` loses precision
  // and would miss the exact 80% boundary.
  const usedFraction = totalGranted > 0 ? (totalGranted - remaining) / totalGranted : 0;
  const warning = !exhausted && usedFraction >= RUN_HOURS_WARNING_RATIO;
  return {
    includedHours: hours(cap),
    usedHours: hours(record.usedMs),
    remainingHours: hours(remaining),
    extraHours: hours(extraRemaining),
    warning,
    exhausted,
    resetsAt: new Date(nextMonthStartMs(input.nowMs)).toISOString(),
    ...(input.topupPricePerHourUsd !== undefined
      ? { topupPricePerHourUsd: input.topupPricePerHourUsd }
      : {}),
    activeSession: record.activeSession === null ? null : sessionView(record.activeSession),
  };
}

/**
 * Stops a session after ten idle minutes and bills the idle window up to the
 * auto-stop time (the machine kept running while idle). Never advances
 * `lastActivityAtMs`, so repeated billing reads cannot postpone the stop.
 */
export function reconcileRunHoursIdle(
  record: RunHoursRecord,
  input: { readonly monthlyRunHours: number; readonly nowMs: number },
): { record: RunHoursRecord; changed: boolean } {
  const reset = resetRunHoursPeriod(record, input.nowMs);
  let changed = reset !== record;
  const session = reset.activeSession;
  if (session === null) return { record: reset, changed };
  const idleDeadline = session.lastActivityAtMs + IDLE_TIMEOUT_MS;
  if (input.nowMs < idleDeadline) return { record: reset, changed };
  const billed = billUsage(reset, IDLE_TIMEOUT_MS, input.monthlyRunHours);
  return {
    record: { ...billed.record, activeSession: null },
    changed: true,
  };
}

export function startRunHoursSession(
  record: RunHoursRecord,
  input: {
    readonly sessionId: string;
    readonly monthlyRunHours: number;
    readonly nowMs: number;
    readonly topupPricePerHourUsd?: number;
  },
): RunHoursOutcome {
  const reconciled = reconcileRunHoursIdle(record, input);
  let current = reconciled.record;
  const summary = () =>
    runHoursSummary(current, {
      monthlyRunHours: input.monthlyRunHours,
      nowMs: input.nowMs,
      ...(input.topupPricePerHourUsd !== undefined
        ? { topupPricePerHourUsd: input.topupPricePerHourUsd }
        : {}),
    });
  if (current.activeSession !== null) {
    return { record: current, summary: summary(), error: "run_session_active" };
  }
  if (remainingMs(current, input.monthlyRunHours) <= 0) {
    return { record: current, summary: summary(), error: "run_hours_exhausted" };
  }
  current = {
    ...current,
    activeSession: {
      sessionId: input.sessionId,
      startedAtMs: input.nowMs,
      lastActivityAtMs: input.nowMs,
    },
  };
  return { record: current, summary: summary() };
}

export function heartbeatRunHoursSession(
  record: RunHoursRecord,
  input: {
    readonly sessionId: string;
    readonly monthlyRunHours: number;
    readonly nowMs: number;
    readonly topupPricePerHourUsd?: number;
  },
): RunHoursOutcome {
  const reconciled = reconcileRunHoursIdle(record, input);
  let current = reconciled.record;
  const summary = () =>
    runHoursSummary(current, {
      monthlyRunHours: input.monthlyRunHours,
      nowMs: input.nowMs,
      ...(input.topupPricePerHourUsd !== undefined
        ? { topupPricePerHourUsd: input.topupPricePerHourUsd }
        : {}),
    });
  const session = current.activeSession;
  if (session === null || session.sessionId !== input.sessionId) {
    return { record: current, summary: summary(), error: "run_session_not_found" };
  }
  const elapsed = Math.max(0, input.nowMs - session.lastActivityAtMs);
  const available = remainingMs(current, input.monthlyRunHours);
  if (elapsed >= available) {
    const billed = billUsage(current, available, input.monthlyRunHours);
    current = { ...billed.record, activeSession: null };
    return { record: current, summary: summary(), error: "run_hours_exhausted" };
  }
  const billed = billUsage(current, elapsed, input.monthlyRunHours);
  current = {
    ...billed.record,
    activeSession: { ...session, lastActivityAtMs: input.nowMs },
  };
  return { record: current, summary: summary() };
}

export function stopRunHoursSession(
  record: RunHoursRecord,
  input: {
    readonly sessionId: string;
    readonly monthlyRunHours: number;
    readonly nowMs: number;
    readonly topupPricePerHourUsd?: number;
  },
): RunHoursOutcome {
  const reconciled = reconcileRunHoursIdle(record, input);
  let current = reconciled.record;
  const summary = () =>
    runHoursSummary(current, {
      monthlyRunHours: input.monthlyRunHours,
      nowMs: input.nowMs,
      ...(input.topupPricePerHourUsd !== undefined
        ? { topupPricePerHourUsd: input.topupPricePerHourUsd }
        : {}),
    });
  const session = current.activeSession;
  // Stopping after an idle auto-stop is idempotent cleanup, not an error.
  if (session === null) return { record: current, summary: summary() };
  if (session.sessionId !== input.sessionId) {
    return { record: current, summary: summary(), error: "run_session_not_found" };
  }
  const elapsed = Math.max(0, input.nowMs - session.lastActivityAtMs);
  const available = remainingMs(current, input.monthlyRunHours);
  const billed = billUsage(current, Math.min(elapsed, available), input.monthlyRunHours);
  current = { ...billed.record, activeSession: null };
  return { record: current, summary: summary() };
}

export function applyRunHoursTopup(
  record: RunHoursRecord,
  input: { readonly hours: number; readonly nowMs: number; readonly monthlyRunHours?: number },
): { record: RunHoursRecord; summary: CloudRunHoursSummary } {
  const reset = resetRunHoursPeriod(record, input.nowMs);
  const current: RunHoursRecord = {
    ...reset,
    extraMs: reset.extraMs + input.hours * MS_PER_HOUR,
  };
  return {
    record: current,
    summary: runHoursSummary(current, {
      monthlyRunHours: input.monthlyRunHours ?? 0,
      nowMs: input.nowMs,
    }),
  };
}
