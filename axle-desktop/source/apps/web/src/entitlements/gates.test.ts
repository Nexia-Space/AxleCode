import { describe, expect, it } from "vite-plus/test";
import type { CloudEntitlements } from "@axle/contracts";

import {
  cloudCopyLocked,
  cloudJobsLocked,
  cloudStorageLimitGb,
  extraRunHoursEnabled,
  monthlyRunHoursLimit,
  pluginLockedForPlan,
  pullRequestReviewsLocked,
  runMachineLocked,
  scheduledTasksLimit,
} from "./gates";
import {
  PLAN_DISPLAY,
  PLAN_ORDER,
  billingPlanTierFromId,
  planSupportsUpgrade,
} from "./planCatalog";

const free: CloudEntitlements = {
  planId: "free",
  cloudJobsEnabled: false,
  monthlyCredits: 20,
  maxConcurrentJobs: 1,
  features: { scheduledTasksMax: 2, pullRequestReviews: false, teamSharing: false },
};

const pro: CloudEntitlements = {
  planId: "pro",
  cloudJobsEnabled: true,
  monthlyCredits: 500,
  maxConcurrentJobs: 4,
  features: { scheduledTasksMax: 50, pullRequestReviews: true, teamSharing: false },
};

describe("entitlement gates", () => {
  it("locks nothing when no plan was positively resolved", () => {
    expect(cloudJobsLocked(null)).toBe(false);
    expect(pullRequestReviewsLocked(null)).toBe(false);
    expect(scheduledTasksLimit(null)).toBeNull();
  });

  it("locks Pro features on the Free plan", () => {
    expect(cloudJobsLocked(free)).toBe(true);
    expect(pullRequestReviewsLocked(free)).toBe(true);
    expect(scheduledTasksLimit(free)).toBe(2);
  });

  it("unlocks everything on Pro", () => {
    expect(cloudJobsLocked(pro)).toBe(false);
    expect(pullRequestReviewsLocked(pro)).toBe(false);
    expect(scheduledTasksLimit(pro)).toBe(50);
  });

  it("keeps GitHub free and locks the other plugins on the Free plan", () => {
    expect(pluginLockedForPlan(free, "github")).toBe(false);
    for (const pluginId of ["jira", "notion", "gmail", "slack", "sentry", "figma"]) {
      expect(pluginLockedForPlan(free, pluginId)).toBe(true);
    }
  });

  it("unlocks every plugin on Pro and fails open without a resolved plan", () => {
    expect(pluginLockedForPlan(pro, "jira")).toBe(false);
    expect(pluginLockedForPlan(null, "jira")).toBe(false);
  });

  it("gates Axle Cloud copy, storage, and run machines conservatively", () => {
    expect(cloudCopyLocked(null)).toBe(false);
    expect(runMachineLocked(null)).toBe(false);
    expect(cloudStorageLimitGb(null)).toBeNull();
    expect(monthlyRunHoursLimit(null)).toBeNull();
    expect(extraRunHoursEnabled(null)).toBe(true);

    expect(cloudCopyLocked(free)).toBe(true);
    expect(runMachineLocked(free)).toBe(true);
    expect(cloudStorageLimitGb(free)).toBe(0);
    expect(monthlyRunHoursLimit(free)).toBe(0);
    expect(extraRunHoursEnabled(free)).toBe(false);

    const proCloud: CloudEntitlements = {
      ...pro,
      cloudCopyEnabled: true,
      cloudStorageLimitGb: 10,
      runMachineEnabled: true,
      monthlyRunHours: 60,
      extraRunHoursEnabled: true,
    };
    expect(cloudCopyLocked(proCloud)).toBe(false);
    expect(runMachineLocked(proCloud)).toBe(false);
    expect(cloudStorageLimitGb(proCloud)).toBe(10);
    expect(monthlyRunHoursLimit(proCloud)).toBe(60);
    expect(extraRunHoursEnabled(proCloud)).toBe(true);
  });

  it("presents only Free and Pro while mapping retired plans to Pro", () => {
    expect(PLAN_ORDER).toEqual(["free", "pro"]);
    expect(PLAN_DISPLAY.pro.price).toBe("$20");
    expect(PLAN_DISPLAY.pro.highlights.join(" ")).toContain("10 GB cloud storage");
    expect(PLAN_DISPLAY.pro.highlights.join(" ")).not.toContain("2,000 Axle credits");
    expect(PLAN_DISPLAY.pro.highlights.join(" ")).not.toContain("Axle Offline");
    expect(billingPlanTierFromId("pro")).toBe("pro");
    expect(billingPlanTierFromId("pro-plus")).toBe("pro");
    expect(billingPlanTierFromId("ultra")).toBe("pro");
    expect(billingPlanTierFromId("free")).toBe("free");
    expect(billingPlanTierFromId(null)).toBeNull();
    expect(planSupportsUpgrade("free")).toBe(true);
    expect(planSupportsUpgrade("pro")).toBe(false);
  });
});
