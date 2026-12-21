// @effect-diagnostics globalDate:off
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { cloudInputHash, createCloudJobStore } from "./cloudStore.ts";
import {
  billingConfigFixture,
  cloudConfigFixture,
  cloudInputFixture,
} from "./cloudTestFixtures.ts";

describe("cloud store request boundaries", () => {
  const query = vi.fn(async () => null);
  const store = createCloudJobStore(query, cloudConfigFixture);
  beforeEach(() => query.mockClear());

  it("binds creation to an authenticated owner, immutable input and operator limits", async () => {
    await store.create("owner-from-auth", cloudInputFixture);
    expect(query).toHaveBeenCalledWith(
      "create",
      expect.objectContaining({
        userId: "owner-from-auth",
        input: cloudInputFixture,
        limits: cloudConfigFixture.environments[0]!.limits,
        maxActiveJobsPerUser: 2,
        inputHash: cloudInputHash(cloudInputFixture),
      }),
    );
  });
  it("keeps manual jobs approval-required and untagged", async () => {
    await store.create("user-a", cloudInputFixture);
    expect(query).toHaveBeenCalledWith(
      "create",
      expect.objectContaining({ runtimeMode: "approval-required", scheduleId: null }),
    );
  });
  it("dispatches scheduled jobs full-access and tagged with the schedule", async () => {
    await store.dispatchScheduled("user-a", cloudInputFixture, "schedule-1");
    expect(query).toHaveBeenCalledWith(
      "create",
      expect.objectContaining({ runtimeMode: "full-access", scheduleId: "schedule-1" }),
    );
  });
  it("lists runs for a schedule under the verified owner", async () => {
    await store.listBySchedule("user-a", "schedule-1");
    expect(query).toHaveBeenCalledWith("list-by-schedule", {
      userId: "user-a",
      scheduleId: "schedule-1",
    });
  });
  it.each([
    "file:///private/repo",
    "ssh://git@github.com/example/repo",
    "https://token@github.com/example/repo",
    "https://github.com:8443/example/repo",
    "https://127.0.0.1/example/repo",
    "https://github.com/example/repo?token=secret",
    "https://github.com/example/../other/repo",
    "https://untrusted.invalid/example/repo",
  ])(
    "rejects unsafe or unconfigured repository %s before touching the queue",
    async (repositoryUrl) => {
      await expect(
        store.create("user-a", { ...cloudInputFixture, repositoryUrl }),
      ).rejects.toMatchObject({ code: "invalid_repository" });
      expect(query).not.toHaveBeenCalled();
    },
  );
  it("rejects models absent from the worker configuration", async () => {
    await expect(
      store.create("user-a", { ...cloudInputFixture, model: "unconfigured" }),
    ).rejects.toMatchObject({ code: "model_unavailable" });
    expect(query).not.toHaveBeenCalled();
  });
  it("generates an unpredictable capability for each claim and applies the pool cap", async () => {
    await store.claim("worker-test", "linux-test");
    await store.claim("worker-test", "linux-test");
    const calls = query.mock.calls as unknown as ReadonlyArray<
      readonly [string, Record<string, unknown>]
    >;
    expect(calls[0]?.[1]).toMatchObject({
      maxConcurrentJobs: 2,
      leaseSeconds: 60,
      leaseToken: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
    expect(calls[0]?.[1].leaseToken).not.toBe(calls[1]?.[1].leaseToken);
  });
  it("rejects result objects outside the job storage namespace", async () => {
    await expect(
      store.update("job-a", "linux-test", {
        workerId: "worker-test",
        leaseToken: "token",
        generation: 1,
        commandId: "finish",
        state: "completed",
        result: {
          sourceRevision: "a".repeat(40),
          headRevision: "b".repeat(40),
          artifacts: [
            {
              kind: "diff",
              storageKey: "jobs/job-b/patch.diff",
              sha256: "c".repeat(64),
              sizeBytes: 1,
            },
          ],
        },
      }),
    ).rejects.toMatchObject({ code: "invalid_result" });
    expect(query).not.toHaveBeenCalled();
  });
  it("hashes reordered objects identically and differing payloads distinctly", () => {
    expect(cloudInputHash({ x: 1, y: { b: 2, a: 3 } })).toBe(
      cloudInputHash({ y: { a: 3, b: 2 }, x: 1 }),
    );
    expect(cloudInputHash({ x: 1 })).not.toBe(cloudInputHash({ x: 2 }));
  });
  it("rejects plans without cloud entitlement before the queue is touched", async () => {
    const gated = createCloudJobStore(query, cloudConfigFixture, {
      plans: [{ planId: "off", cloudJobsEnabled: false, monthlyCredits: 0, maxConcurrentJobs: 1 }],
      defaultPlanId: "off",
      creditsPerMinute: 3,
    });
    await expect(gated.create("user-a", cloudInputFixture)).rejects.toMatchObject({
      code: "cloud_not_entitled",
    });
    expect(query).not.toHaveBeenCalledWith("create", expect.anything());
  });
  it("lets an active paid subscription outrank the default plan", async () => {
    const subscriptionQuery = vi.fn(async (operation: string) =>
      operation === "subscription-get" ? { planId: "pro", status: "active" } : null,
    );
    const gated = createCloudJobStore(subscriptionQuery, cloudConfigFixture, {
      plans: [
        { planId: "free", cloudJobsEnabled: false, monthlyCredits: 0, maxConcurrentJobs: 1 },
        { planId: "pro", cloudJobsEnabled: true, monthlyCredits: 300, maxConcurrentJobs: 2 },
      ],
      defaultPlanId: "free",
      creditsPerMinute: 3,
    });
    await gated.create("user-b", cloudInputFixture);
    expect(subscriptionQuery).toHaveBeenCalledWith("subscription-get", { userId: "user-b" });
    expect(subscriptionQuery).toHaveBeenCalledWith(
      "create",
      expect.objectContaining({
        planId: "pro",
        monthlyCredits: 300,
        maxActiveJobsPerUser: 2,
      }),
    );
  });
  it("ignores stale subscriptions and unknown plan ids", async () => {
    const cases = [
      { planId: "pro", status: "canceled" },
      { planId: "enterprise", status: "active" },
      { planId: 42, status: "active" },
    ];
    for (const subscription of cases) {
      const subscriptionQuery = vi.fn(async (operation: string) =>
        operation === "subscription-get" ? subscription : null,
      );
      const gated = createCloudJobStore(subscriptionQuery, cloudConfigFixture, {
        plans: [
          { planId: "free", cloudJobsEnabled: false, monthlyCredits: 0, maxConcurrentJobs: 1 },
          { planId: "pro", cloudJobsEnabled: true, monthlyCredits: 300, maxConcurrentJobs: 2 },
        ],
        defaultPlanId: "free",
        creditsPerMinute: 3,
      });
      await expect(gated.create("user-b", cloudInputFixture)).rejects.toMatchObject({
        code: "cloud_not_entitled",
      });
      expect(subscriptionQuery).not.toHaveBeenCalledWith("create", expect.anything());
    }
  });
  it("honours an active plan pass only until it expires", async () => {
    const plans = [
      { planId: "free", cloudJobsEnabled: false, monthlyCredits: 0, maxConcurrentJobs: 1 },
      { planId: "pro", cloudJobsEnabled: true, monthlyCredits: 300, maxConcurrentJobs: 2 },
    ];
    for (const expiresAt of [new Date(Date.now() + 60_000).toISOString(), null, undefined]) {
      const subscriptionQuery = vi.fn(async (operation: string) =>
        operation === "subscription-get" ? { planId: "pro", status: "active", expiresAt } : null,
      );
      const gated = createCloudJobStore(subscriptionQuery, cloudConfigFixture, {
        plans,
        defaultPlanId: "free",
        creditsPerMinute: 3,
      });
      await gated.create("user-pass", cloudInputFixture);
      expect(subscriptionQuery).toHaveBeenCalledWith(
        "create",
        expect.objectContaining({ planId: "pro" }),
      );
    }
    for (const expiresAt of [new Date(Date.now() - 60_000).toISOString(), "not-a-date"]) {
      const subscriptionQuery = vi.fn(async (operation: string) =>
        operation === "subscription-get" ? { planId: "pro", status: "active", expiresAt } : null,
      );
      const gated = createCloudJobStore(subscriptionQuery, cloudConfigFixture, {
        plans,
        defaultPlanId: "free",
        creditsPerMinute: 3,
      });
      await expect(gated.create("user-pass", cloudInputFixture)).rejects.toMatchObject({
        code: "cloud_not_entitled",
      });
      expect(subscriptionQuery).not.toHaveBeenCalledWith("create", expect.anything());
    }
  });
  it("prefers operator plan assignments over recorded subscriptions", async () => {
    const subscriptionQuery = vi.fn(async () => ({ planId: "free", status: "active" }));
    const gated = createCloudJobStore(subscriptionQuery, cloudConfigFixture, {
      plans: [
        { planId: "free", cloudJobsEnabled: false, monthlyCredits: 0, maxConcurrentJobs: 1 },
        { planId: "pro", cloudJobsEnabled: true, monthlyCredits: 300, maxConcurrentJobs: 2 },
      ],
      defaultPlanId: "free",
      userPlans: { "user-a": "pro" },
      creditsPerMinute: 3,
    });
    await gated.create("user-a", cloudInputFixture);
    expect(subscriptionQuery).not.toHaveBeenCalledWith("subscription-get", expect.anything());
    expect(subscriptionQuery).toHaveBeenCalledWith(
      "create",
      expect.objectContaining({ planId: "pro" }),
    );
  });
  it("forwards webhook events to the billing command and reports application", async () => {
    const subscriptionQuery = vi.fn(async (operation: string) =>
      operation === "webhook-apply" ? { applied: true, granted: true } : null,
    );
    const gated = createCloudJobStore(subscriptionQuery, cloudConfigFixture, billingConfigFixture);
    const outcome = await gated.applyWebhookEvent({
      eventId: "evt_1234567890abcdef",
      eventType: "collection.succeeded",
      userId: "user-b",
      planId: "pro",
      providerReference: "chg_1234567890abcdef",
    });
    expect(subscriptionQuery).toHaveBeenCalledWith("webhook-apply", {
      eventId: "evt_1234567890abcdef",
      eventType: "collection.succeeded",
      userId: "user-b",
      planId: "pro",
      providerReference: "chg_1234567890abcdef",
    });
    expect(outcome).toEqual({ applied: true, granted: true });
  });
  it("resolves plan limits server-side and forwards the reservation rate", async () => {
    const gated = createCloudJobStore(query, cloudConfigFixture, {
      plans: [{ planId: "pro", cloudJobsEnabled: true, monthlyCredits: 300, maxConcurrentJobs: 1 }],
      defaultPlanId: "pro",
      creditsPerMinute: 3,
    });
    await gated.create("user-a", cloudInputFixture);
    expect(query).toHaveBeenCalledWith(
      "create",
      expect.objectContaining({
        maxActiveJobsPerUser: 1,
        planId: "pro",
        monthlyCredits: 300,
        creditsPerMinute: 3,
      }),
    );
  });
  it("validates operator grants before any ledger write", async () => {
    await expect(store.grant("user-a", { entryId: "bad id", amount: 5 })).rejects.toMatchObject({
      code: "invalid_entry_id",
    });
    await expect(store.grant("user-a", { entryId: "top-up-1", amount: 0 })).rejects.toMatchObject({
      code: "invalid_amount",
    });
    await expect(store.grant("user-a", { entryId: "top-up-1", amount: 5.5 })).rejects.toMatchObject(
      { code: "invalid_amount" },
    );
    expect(query).not.toHaveBeenCalled();
    await store.grant("user-a", { entryId: "top-up-1", amount: 25, note: "support" });
    expect(query).toHaveBeenCalledWith("grant", {
      userId: "user-a",
      entryId: "top-up-1",
      amount: 25,
      note: "support",
      planId: "operator",
      monthlyCredits: 0,
    });
  });
  it("forwards run-hour settings and the top-up price with the billing view", async () => {
    const runHours = {
      includedHours: 60,
      usedHours: 4,
      remainingHours: 56,
      extraHours: 0,
      warning: false,
      exhausted: false,
      resetsAt: "2026-12-01T00:00:00.000Z",
      topupPricePerHourUsd: 0.5,
      activeSession: null,
    };
    const billingQuery = vi.fn(async (operation: string) =>
      operation === "billing"
        ? {
            account: { planId: "pro", balance: 120, updatedAt: "2026-11-01T00:00:00.000Z" },
            entries: [],
            runHours,
          }
        : null,
    );
    const gated = createCloudJobStore(billingQuery, cloudConfigFixture, {
      ...billingConfigFixture,
      extraRunHoursPriceUsd: 0.75,
    });
    const view = await gated.billing("user-a");
    expect(billingQuery).toHaveBeenCalledWith("billing", {
      userId: "user-a",
      planId: "pro",
      monthlyCredits: 120,
      monthlyRunHours: 60,
      runHoursTopupPriceUsd: 0.75,
    });
    expect(view.account.entitlements?.monthlyRunHours).toBe(60);
    expect(view.runHours).toEqual(runHours);
  });
  it("gates run-machine starts on the Pro entitlement and validates session ids", async () => {
    const billingQuery = vi.fn(async (operation: string) =>
      operation === "run-session-start"
        ? {
            includedHours: 60,
            usedHours: 0,
            remainingHours: 60,
            extraHours: 0,
            warning: false,
            exhausted: false,
            resetsAt: "2026-12-01T00:00:00.000Z",
            activeSession: null,
          }
        : null,
    );
    const gated = createCloudJobStore(billingQuery, cloudConfigFixture, billingConfigFixture);
    await expect(gated.startRunSession("user-a", "bad id")).rejects.toMatchObject({
      code: "invalid_session_id",
    });
    await expect(gated.startRunSession("user-b", "session-1")).rejects.toMatchObject({
      code: "run_machine_not_entitled",
    });
    expect(billingQuery).not.toHaveBeenCalledWith("run-session-start", expect.anything());
    const summary = await gated.startRunSession("user-a", "session-1");
    expect(summary.remainingHours).toBe(60);
    expect(billingQuery).toHaveBeenCalledWith("run-session-start", {
      userId: "user-a",
      sessionId: "session-1",
      monthlyRunHours: 60,
      runHoursTopupPriceUsd: 0.5,
    });
  });
  it("denies run machines entirely without a billing configuration", async () => {
    await expect(store.startRunSession("user-a", "session-1")).rejects.toMatchObject({
      code: "run_machine_not_entitled",
    });
    expect(query).not.toHaveBeenCalled();
  });
  it("allows run-session activity and stop for downgraded accounts to clean up", async () => {
    const cleanupQuery = vi.fn(async () => null);
    const gated = createCloudJobStore(cleanupQuery, cloudConfigFixture, billingConfigFixture);
    await gated.heartbeatRunSession("user-b", "session-1");
    await gated.stopRunSession("user-b", "session-1");
    expect(cleanupQuery).toHaveBeenCalledWith("run-session-activity", {
      userId: "user-b",
      sessionId: "session-1",
      monthlyRunHours: 0,
      runHoursTopupPriceUsd: 0,
    });
    expect(cleanupQuery).toHaveBeenCalledWith("run-session-stop", {
      userId: "user-b",
      sessionId: "session-1",
      monthlyRunHours: 0,
      runHoursTopupPriceUsd: 0,
    });
  });
  it("forwards plan-pass webhook entitlements and rejects invalid durations", async () => {
    const webhookQuery = vi.fn(async () => ({ applied: true, granted: true }));
    const gated = createCloudJobStore(webhookQuery, cloudConfigFixture, billingConfigFixture);
    for (const planPassDays of [0, -1, 1.5]) {
      await expect(
        gated.applyWebhookEvent({
          eventId: "evt_pass",
          eventType: "collection.succeeded",
          userId: "user-b",
          planId: "pro",
          providerReference: "chg_pass",
          planPassDays,
        }),
      ).rejects.toMatchObject({ code: "invalid_request" });
    }
    await expect(
      gated.applyWebhookEvent({
        eventId: "evt_pass",
        eventType: "collection.succeeded",
        userId: "user-b",
        planId: "pro",
        providerReference: "chg_pass",
        planPassDays: 30,
        runHoursTopupSeconds: 3600,
      }),
    ).rejects.toMatchObject({ code: "invalid_request" });
    expect(webhookQuery).not.toHaveBeenCalled();
    expect(
      await gated.applyWebhookEvent({
        eventId: "evt_pass",
        eventType: "collection.succeeded",
        userId: "user-b",
        planId: "pro",
        providerReference: "chg_pass",
        planPassDays: 30,
      }),
    ).toEqual({ applied: true, granted: true });
    expect(webhookQuery).toHaveBeenCalledWith("webhook-apply", {
      eventId: "evt_pass",
      eventType: "collection.succeeded",
      userId: "user-b",
      planId: "pro",
      providerReference: "chg_pass",
      planPassDays: 30,
    });
  });
  it("forwards run-hour top-up webhook payloads and rejects invalid quantities", async () => {
    const webhookQuery = vi.fn(async () => ({ applied: true, granted: true }));
    const gated = createCloudJobStore(webhookQuery, cloudConfigFixture, billingConfigFixture);
    await expect(
      gated.applyWebhookEvent({
        eventId: "evt_hours",
        eventType: "collection.succeeded",
        userId: "user-b",
        planId: null,
        providerReference: "chg_hours",
        runHoursTopupSeconds: 0,
      }),
    ).rejects.toMatchObject({ code: "invalid_amount" });
    await expect(
      gated.applyWebhookEvent({
        eventId: "evt_hours",
        eventType: "collection.succeeded",
        userId: "user-b",
        planId: null,
        providerReference: "chg_hours",
        runHoursTopupSeconds: 1.5,
      }),
    ).rejects.toMatchObject({ code: "invalid_amount" });
    expect(webhookQuery).not.toHaveBeenCalled();
    expect(
      await gated.applyWebhookEvent({
        eventId: "evt_hours",
        eventType: "collection.succeeded",
        userId: "user-b",
        planId: null,
        providerReference: "chg_hours",
        runHoursTopupSeconds: 36_000,
      }),
    ).toEqual({ applied: true, granted: true });
    expect(webhookQuery).toHaveBeenCalledWith("webhook-apply", {
      eventId: "evt_hours",
      eventType: "collection.succeeded",
      userId: "user-b",
      planId: null,
      providerReference: "chg_hours",
      runHoursTopupSeconds: 36_000,
    });
  });
});
