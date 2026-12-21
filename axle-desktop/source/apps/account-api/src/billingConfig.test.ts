import { describe, expect, it } from "vite-plus/test";
import { DEFAULT_EXTRA_RUN_HOURS_PRICE_USD } from "@axle/contracts";
import {
  DEFAULT_PLAN_FEATURES,
  extraRunHoursPriceUsd,
  readBillingConfig,
  resolveCloudJobEntitlement,
  resolvePlanEntitlement,
} from "./billingConfig.ts";

const valid = {
  plans: [
    { planId: "free", cloudJobsEnabled: false, monthlyCredits: 20, maxConcurrentJobs: 1 },
    {
      planId: "pro",
      cloudJobsEnabled: true,
      monthlyCredits: 500,
      maxConcurrentJobs: 4,
      features: {
        scheduledTasksMax: 50,
        pullRequestReviews: true,
        teamSharing: false,
      },
      cloudCopyEnabled: true,
      cloudStorageLimitGb: 10,
      runMachineEnabled: true,
      monthlyRunHours: 60,
      extraRunHoursEnabled: true,
    },
  ],
  defaultPlanId: "free",
  userPlans: { "user-a": "pro" },
  creditsPerMinute: 3,
  adminToken: "test-only-admin-credential-1234567890123456",
};

describe("billing configuration", () => {
  it("treats an absent or blank configuration as unmetered", () => {
    expect(readBillingConfig({})).toBeNull();
    expect(readBillingConfig({ AXLE_BILLING_CONFIG: "   " })).toBeNull();
  });
  it("parses a valid plan set", () => {
    const config = readBillingConfig({ AXLE_BILLING_CONFIG: JSON.stringify(valid) });
    expect(config?.creditsPerMinute).toBe(3);
    expect(config?.plans).toHaveLength(2);
    expect(config?.adminToken).toBe("test-only-admin-credential-1234567890123456");
  });
  it.each([
    ["not json", "AXLE_BILLING_CONFIG is invalid. See docs/cloud-execution.md."],
    [
      JSON.stringify({ ...valid, defaultPlanId: "missing" }),
      "AXLE_BILLING_CONFIG is invalid. See docs/cloud-execution.md.",
    ],
    [
      JSON.stringify({ ...valid, plans: [valid.plans[0], valid.plans[0]] }),
      "AXLE_BILLING_CONFIG is invalid. See docs/cloud-execution.md.",
    ],
    [
      JSON.stringify({ ...valid, userPlans: { "user-a": "unknown" } }),
      "AXLE_BILLING_CONFIG is invalid. See docs/cloud-execution.md.",
    ],
    [
      JSON.stringify({ ...valid, creditsPerMinute: -1 }),
      "AXLE_BILLING_CONFIG is invalid. See docs/cloud-execution.md.",
    ],
    [
      JSON.stringify({ ...valid, adminToken: "too-short" }),
      "AXLE_BILLING_CONFIG is invalid. See docs/cloud-execution.md.",
    ],
  ])("rejects invalid configuration %s without echoing it", (raw, message) => {
    expect(() => readBillingConfig({ AXLE_BILLING_CONFIG: raw })).toThrowError(message);
  });
  it("resolves the default plan and per-user assignments server-side", () => {
    const config = readBillingConfig({ AXLE_BILLING_CONFIG: JSON.stringify(valid) })!;
    expect(resolveCloudJobEntitlement(config, "user-a")).toEqual({
      planId: "pro",
      cloudJobsEnabled: true,
      monthlyCredits: 500,
      maxConcurrentJobs: 4,
      features: {
        scheduledTasksMax: 50,
        pullRequestReviews: true,
        teamSharing: false,
      },
      cloudCopyEnabled: true,
      cloudStorageLimitGb: 10,
      runMachineEnabled: true,
      monthlyRunHours: 60,
      extraRunHoursEnabled: true,
    });
    expect(resolveCloudJobEntitlement(config, "stranger")).toEqual({
      planId: "free",
      cloudJobsEnabled: false,
      monthlyCredits: 20,
      maxConcurrentJobs: 1,
      features: DEFAULT_PLAN_FEATURES,
      cloudCopyEnabled: false,
      cloudStorageLimitGb: 0,
      runMachineEnabled: false,
      monthlyRunHours: 0,
      extraRunHoursEnabled: false,
    });
  });
  it("defaults omitted Axle Cloud capabilities to off/zero", () => {
    const legacy = readBillingConfig({
      AXLE_BILLING_CONFIG: JSON.stringify({
        ...valid,
        plans: [
          valid.plans[0],
          { planId: "pro", cloudJobsEnabled: true, monthlyCredits: 500, maxConcurrentJobs: 4 },
        ],
      }),
    })!;
    expect(resolvePlanEntitlement(legacy, "pro")).toMatchObject({
      cloudCopyEnabled: false,
      cloudStorageLimitGb: 0,
      runMachineEnabled: false,
      monthlyRunHours: 0,
      extraRunHoursEnabled: false,
    });
  });
  it("prices extra run hours from configuration with a documented default", () => {
    const config = readBillingConfig({ AXLE_BILLING_CONFIG: JSON.stringify(valid) })!;
    expect(extraRunHoursPriceUsd(config)).toBe(DEFAULT_EXTRA_RUN_HOURS_PRICE_USD);
    const priced = readBillingConfig({
      AXLE_BILLING_CONFIG: JSON.stringify({ ...valid, extraRunHoursPriceUsd: 0.75 }),
    })!;
    expect(extraRunHoursPriceUsd(priced)).toBe(0.75);
  });
  it.each([
    ["negative cloud storage", { cloudStorageLimitGb: -1 }],
    ["negative monthly run hours", { monthlyRunHours: -1 }],
    ["excessive monthly run hours", { monthlyRunHours: 745 }],
    ["fractional monthly run hours", { monthlyRunHours: 1.5 }],
    ["non-boolean cloud copy flag", { cloudCopyEnabled: "yes" }],
    ["non-boolean extra-hours flag", { extraRunHoursEnabled: 1 }],
  ])("rejects invalid plan cloud fields (%s)", (_label, overrides) => {
    const plans = [{ ...valid.plans[1], ...overrides }, valid.plans[0]];
    expect(() =>
      readBillingConfig({ AXLE_BILLING_CONFIG: JSON.stringify({ ...valid, plans }) }),
    ).toThrowError("AXLE_BILLING_CONFIG is invalid. See docs/cloud-execution.md.");
  });
  it.each([[0], [-0.5], [100.01], ["0.5"]])(
    "rejects invalid extra run-hour price %s",
    (extraRunHoursPriceUsd) => {
      expect(() =>
        readBillingConfig({
          AXLE_BILLING_CONFIG: JSON.stringify({ ...valid, extraRunHoursPriceUsd }),
        }),
      ).toThrowError("AXLE_BILLING_CONFIG is invalid. See docs/cloud-execution.md.");
    },
  );
  it("falls back to conservative feature defaults for plans that omit them", () => {
    expect(DEFAULT_PLAN_FEATURES).toEqual({
      scheduledTasksMax: 2,
      pullRequestReviews: false,
      teamSharing: false,
    });
  });
  it.each([
    [
      "negative scheduled task limit",
      { scheduledTasksMax: -1, pullRequestReviews: true, teamSharing: false },
    ],
    [
      "oversized scheduled task limit",
      {
        scheduledTasksMax: 1001,
        pullRequestReviews: true,
        teamSharing: false,
      },
    ],
    ["missing review switch", { scheduledTasksMax: 10, teamSharing: false }],
  ])("rejects invalid plan features (%s)", (_label, features) => {
    const plans = [{ ...valid.plans[1], features }];
    expect(() =>
      readBillingConfig({ AXLE_BILLING_CONFIG: JSON.stringify({ ...valid, plans }) }),
    ).toThrowError("AXLE_BILLING_CONFIG is invalid. See docs/cloud-execution.md.");
  });
});
