import { RUN_HOURS_WARNING_RATIO, type CloudRunHoursSummary } from "@axle/contracts";

export type RunHoursWarningLevel = "normal" | "warning" | "exhausted";

/** Compact hour label: whole hours stay whole, fractions show up to two decimals. */
export function formatRunHours(hours: number): string {
  const safe = Number.isFinite(hours) ? Math.max(0, hours) : 0;
  const rounded = Math.round(safe * 100) / 100;
  return Number.isInteger(rounded)
    ? String(rounded)
    : rounded.toFixed(2).replace(/0+$/u, "").replace(/\.$/u, "");
}

export function formatUsdPrice(usd: number): string {
  const safe = Number.isFinite(usd) && usd > 0 ? usd : 0;
  return `$${safe.toFixed(2)}`;
}

/** Share of this period's total run-hour pool already used, clamped to 0..100. */
export function runHoursPercentUsed(summary: CloudRunHoursSummary): number {
  const total = summary.usedHours + summary.remainingHours;
  if (!(total > 0)) return 0;
  return Math.min(100, Math.max(0, (summary.usedHours / total) * 100));
}

export function runHoursWarningLevel(summary: CloudRunHoursSummary): RunHoursWarningLevel {
  if (summary.exhausted || summary.remainingHours <= 0) return "exhausted";
  if (summary.warning || runHoursPercentUsed(summary) >= RUN_HOURS_WARNING_RATIO * 100) {
    return "warning";
  }
  return "normal";
}

export function describeRunHoursStatus(summary: CloudRunHoursSummary): string {
  const level = runHoursWarningLevel(summary);
  if (level === "exhausted") return "No run hours left this month.";
  const remaining = formatRunHours(summary.remainingHours);
  const total = formatRunHours(summary.usedHours + summary.remainingHours);
  if (level === "warning") return `Running low: ${remaining} of ${total} hours left.`;
  return `${remaining} of ${total} hours left this month.`;
}

/** Rounded USD total for a whole-hour top-up. */
export function runHoursTopupPriceUsd(hours: number, pricePerHourUsd: number): number {
  if (
    !Number.isFinite(hours) ||
    !Number.isFinite(pricePerHourUsd) ||
    hours <= 0 ||
    pricePerHourUsd <= 0
  ) {
    return 0;
  }
  return Math.round(hours * pricePerHourUsd * 100) / 100;
}
