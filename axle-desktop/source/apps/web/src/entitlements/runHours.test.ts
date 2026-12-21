import type { CloudRunHoursSummary } from "@axle/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  describeRunHoursStatus,
  formatRunHours,
  formatUsdPrice,
  runHoursPercentUsed,
  runHoursTopupPriceUsd,
  runHoursWarningLevel,
} from "./runHours";

function summary(overrides: Partial<CloudRunHoursSummary> = {}): CloudRunHoursSummary {
  return {
    includedHours: 60,
    usedHours: 0,
    remainingHours: 60,
    extraHours: 0,
    warning: false,
    exhausted: false,
    resetsAt: "2027-01-01T00:00:00.000Z",
    topupPricePerHourUsd: 0.5,
    activeSession: null,
    ...overrides,
  };
}

describe("run-hours presentation helpers", () => {
  it("formats hours and prices compactly", () => {
    expect(formatRunHours(60)).toBe("60");
    expect(formatRunHours(59.5)).toBe("59.5");
    expect(formatRunHours(1.234)).toBe("1.23");
    expect(formatRunHours(Number.NaN)).toBe("0");
    expect(formatUsdPrice(0.5)).toBe("$0.50");
    expect(formatUsdPrice(-1)).toBe("$0.00");
  });

  it("computes usage against the total available pool", () => {
    expect(runHoursPercentUsed(summary())).toBe(0);
    expect(runHoursPercentUsed(summary({ usedHours: 48, remainingHours: 12 }))).toBe(80);
    expect(runHoursPercentUsed(summary({ usedHours: 65, remainingHours: 5 }))).toBeCloseTo(
      92.857,
      2,
    );
    expect(runHoursPercentUsed(summary({ usedHours: 0, remainingHours: 0 }))).toBe(0);
  });

  it("escalates to warning at 80% and exhausted at zero", () => {
    expect(runHoursWarningLevel(summary())).toBe("normal");
    expect(runHoursWarningLevel(summary({ usedHours: 47, remainingHours: 13 }))).toBe("normal");
    expect(runHoursWarningLevel(summary({ usedHours: 48, remainingHours: 12 }))).toBe("warning");
    expect(
      runHoursWarningLevel(summary({ usedHours: 48, remainingHours: 12, warning: true })),
    ).toBe("warning");
    expect(runHoursWarningLevel(summary({ usedHours: 60, remainingHours: 0 }))).toBe("exhausted");
    expect(
      runHoursWarningLevel(summary({ usedHours: 60, remainingHours: 0, exhausted: true })),
    ).toBe("exhausted");
  });

  it("describes normal, warning, and exhausted states", () => {
    expect(describeRunHoursStatus(summary())).toBe("60 of 60 hours left this month.");
    expect(describeRunHoursStatus(summary({ usedHours: 48, remainingHours: 12 }))).toBe(
      "Running low: 12 of 60 hours left.",
    );
    expect(
      describeRunHoursStatus(summary({ usedHours: 60, remainingHours: 0, exhausted: true })),
    ).toBe("No run hours left this month.");
  });

  it("prices whole-hour top-ups to cents", () => {
    expect(runHoursTopupPriceUsd(10, 0.5)).toBe(5);
    expect(runHoursTopupPriceUsd(3, 0.333)).toBe(1);
    expect(runHoursTopupPriceUsd(0, 0.5)).toBe(0);
    expect(runHoursTopupPriceUsd(10, Number.NaN)).toBe(0);
  });
});
