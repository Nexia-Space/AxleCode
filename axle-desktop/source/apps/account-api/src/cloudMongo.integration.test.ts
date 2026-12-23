// @effect-diagnostics nodeBuiltinImport:off cryptoRandomUUID:off globalDate:off
import * as NodeCrypto from "node:crypto";
import { MongoClient, type Db } from "mongodb";
import type { MongoMemoryReplSet } from "mongodb-memory-server";
import { startMongoMemoryReplSet } from "./mongoTestServer.ts";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vite-plus/test";

import type { CloudJobLease, CloudJobLimits } from "@axle/contracts";
import { createCloudScheduleStore } from "./cloudScheduleStore.ts";
import { createCloudDatabase, createCloudJobStore } from "./cloudStore.ts";
import {
  billingConfigFixture,
  cloudConfigFixture,
  cloudInputFixture,
  cloudScheduleFixture,
} from "./cloudTestFixtures.ts";

// Runs against a real in-memory replica set so multi-document transactions,
// unique-index races, and advisory-style locks are exercised for real.
describe("cloud Mongo transactions (in-memory replica set)", () => {
  let replSet: MongoMemoryReplSet;
  let client: MongoClient;
  let db: Db;
  let database: ReturnType<typeof createCloudDatabase>;
  let userId: string;

  beforeAll(async () => {
    replSet = await startMongoMemoryReplSet();
    client = new MongoClient(replSet.getUri());
    await client.connect();
  });

  afterAll(async () => {
    await client?.close();
    await replSet?.stop();
  });

  beforeEach(async () => {
    db = client.db("axle");
    await db.dropDatabase();
    database = createCloudDatabase(db);
    await database.migrate();
    userId = `cloud-test-${NodeCrypto.randomUUID()}`;
  });

  const store = () => createCloudJobStore(database.query, cloudConfigFixture);
  const billedStore = (limitOverrides: Partial<CloudJobLimits> = {}) => {
    const base = cloudConfigFixture.environments[0]!;
    const config = {
      ...cloudConfigFixture,
      environments: [
        { ...base, limits: { ...base.limits, maxDurationSeconds: 300, ...limitOverrides } },
      ],
    };
    return createCloudJobStore(database.query, config, billingConfigFixture);
  };
  const credentials = (lease: CloudJobLease) => ({
    workerId: "worker-test",
    leaseToken: lease.leaseToken,
    generation: lease.job.generation,
  });
  const create = (commandId = "create-1", instance = store()) =>
    instance.create(userId, { ...cloudInputFixture, commandId });
  const claim = async (instance = store()) => {
    const lease = await instance.claim("worker-test", "linux-test");
    expect(lease).not.toBeNull();
    return lease!;
  };
  const finish = async (instance: ReturnType<typeof store>, lease: CloudJobLease) => {
    const jobId = lease.job.jobId;
    const auth = credentials(lease);
    await instance.update(jobId, "linux-test", { ...auth, commandId: "run", state: "running" });
    await instance.update(jobId, "linux-test", {
      ...auth,
      commandId: "finalize",
      state: "finalizing",
    });
    return instance.update(jobId, "linux-test", {
      ...auth,
      commandId: "complete",
      state: "completed",
      result: {
        sourceRevision: cloudInputFixture.sourceRevision,
        headRevision: "b".repeat(40),
        artifacts: [],
      },
    });
  };

  const runHoursAccount = (accountId: string) =>
    db
      .collection<{
        _id: string;
        periodMonth: string;
        usedMs: number;
        extraMs: number;
        activeSession: {
          sessionId: string;
          startedAt: Date;
          lastActivityAt: Date;
        } | null;
      }>("axle_run_hour_accounts")
      .findOne({ _id: accountId });
  const setRunSessionActivity = async (accountId: string, lastActivityAt: Date) => {
    await db
      .collection<{ _id: string }>("axle_run_hour_accounts")
      .updateOne({ _id: accountId }, { $set: { "activeSession.lastActivityAt": lastActivityAt } });
  };

  it("persists idempotent creation, ownership and replay across fresh store instances", async () => {
    const first = await create();
    expect(first.created).toBe(true);
    const restarted = createCloudJobStore(database.query, cloudConfigFixture);
    expect(await restarted.create(userId, cloudInputFixture)).toEqual({
      job: first.job,
      created: false,
    });
    await expect(
      restarted.create(userId, { ...cloudInputFixture, prompt: "Different work" }),
    ).rejects.toMatchObject({ code: "idempotency_conflict" });
    await expect(restarted.get("other-user", first.job.jobId)).rejects.toMatchObject({
      code: "not_found",
    });
    const events = await restarted.events(userId, first.job.jobId, 0, 100);
    expect(events.events.map((event) => event.sequence)).toEqual([1]);
    expect((await restarted.events(userId, first.job.jobId, 1, 100)).events).toEqual([]);
    expect(JSON.stringify(first.job)).not.toContain("leaseToken");
  });

  it("atomically enforces owner admission and environment concurrency limits", async () => {
    const admitted = await Promise.allSettled([create("one"), create("two"), create("three")]);
    expect(admitted.filter((result) => result.status === "fulfilled")).toHaveLength(2);
    const rejected = admitted.find((result) => result.status === "rejected");
    expect(rejected).toMatchObject({ status: "rejected", reason: { code: "capacity_exceeded" } });
    const leases = await Promise.all([
      store().claim("worker-test", "linux-test"),
      store().claim("worker-test", "linux-test"),
      store().claim("worker-test", "linux-test"),
    ]);
    expect(leases.filter(Boolean)).toHaveLength(2);
    expect(
      new Set(leases.filter((lease) => lease !== null).map((lease) => lease.job.jobId)).size,
    ).toBe(2);
  });

  it("round-trips a durable approval and accepts a lost-response completion retry exactly once", async () => {
    await create();
    const lease = await claim();
    const jobId = lease.job.jobId;
    const auth = credentials(lease);
    await store().update(jobId, "linux-test", { ...auth, commandId: "running", state: "running" });
    await store().update(jobId, "linux-test", {
      ...auth,
      commandId: "ask",
      state: "waiting_for_approval",
      pendingRequest: { requestId: "approval-1", kind: "approval", payload: { tool: "shell" } },
    });
    await expect(
      store().update(jobId, "linux-test", { ...auth, commandId: "early-resume", state: "running" }),
    ).rejects.toMatchObject({ code: "request_not_answered" });
    const response = {
      commandId: "approve",
      requestId: "approval-1",
      payload: { decision: "accept" },
    };
    await store().respond(userId, jobId, response);
    await store().respond(userId, jobId, response);
    expect((await store().heartbeat(jobId, "linux-test", auth)).response).toEqual({
      requestId: "approval-1",
      payload: response.payload,
    });
    await store().update(jobId, "linux-test", { ...auth, commandId: "resume", state: "running" });
    await store().update(jobId, "linux-test", {
      ...auth,
      commandId: "finalize",
      state: "finalizing",
    });
    const completion = {
      ...auth,
      commandId: "complete",
      state: "completed" as const,
      result: {
        sourceRevision: cloudInputFixture.sourceRevision,
        headRevision: "b".repeat(40),
        artifacts: [],
      },
    };
    const completed = await store().update(jobId, "linux-test", completion);
    expect(await store().update(jobId, "linux-test", completion)).toEqual(completed);
    await expect(
      store().update(jobId, "linux-test", { ...completion, commandId: "new-completion" }),
    ).rejects.toMatchObject({ code: "lease_lost" });
    expect(
      (await store().events(userId, jobId, 0, 100)).events.filter(
        (event) => event.kind === "response",
      ),
    ).toHaveLength(1);
    expect(completed.state).toBe("completed");
  });

  it("reserves storage before upload, commits it idempotently, and exposes it only through the completed result", async () => {
    userId = "user-a";
    const billed = billedStore();
    const created = await billed.create(userId, cloudInputFixture);
    const lease = await claim(billed);
    const jobId = created.job.jobId;
    const auth = credentials(lease);
    await billed.update(jobId, "linux-test", { ...auth, commandId: "run", state: "running" });
    await billed.update(jobId, "linux-test", {
      ...auth,
      commandId: "finalize",
      state: "finalizing",
    });

    const storageObjects = db.collection<{
      _id: string;
      userId: string;
      jobId: string;
      kind: string;
      sha256: string;
      sizeBytes: number;
      state: string;
      createdAt: Date;
      updatedAt: Date;
    }>("axle_cloud_storage_objects");
    await storageObjects.insertOne({
      _id: "jobs/existing/diff/large.diff",
      userId,
      jobId: "existing",
      kind: "diff",
      sha256: "e".repeat(64),
      sizeBytes: 10 * 1024 * 1024 * 1024 - 1,
      state: "committed",
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    const content = "diff --git a/file b/file\n+change\n";
    const artifact = {
      kind: "diff" as const,
      name: "changes.diff",
      sha256: NodeCrypto.createHash("sha256").update(content).digest("hex"),
      sizeBytes: Buffer.byteLength(content),
    };
    await expect(
      billed.authorizeArtifactUpload({ jobId, environmentId: "linux-test", ...auth, artifact }),
    ).rejects.toMatchObject({ code: "storage_quota_exceeded" });
    await storageObjects.deleteOne({ _id: "jobs/existing/diff/large.diff" });

    const target = await billed.authorizeArtifactUpload({
      jobId,
      environmentId: "linux-test",
      ...auth,
      artifact,
    });
    expect(target).toMatchObject({ userId, storageKey: `jobs/${jobId}/diff/changes.diff` });
    expect(await storageObjects.findOne({ _id: target.storageKey })).toMatchObject({
      userId,
      jobId,
      state: "pending",
      sizeBytes: artifact.sizeBytes,
    });
    expect(
      await billed.authorizeArtifactUpload({
        jobId,
        environmentId: "linux-test",
        ...auth,
        artifact,
      }),
    ).toEqual(target);
    await billed.commitArtifactUpload(target);
    await billed.commitArtifactUpload(target);

    await expect(
      billed.artifactDownload(userId, jobId, artifact.kind, artifact.name),
    ).rejects.toMatchObject({ code: "not_found" });
    await billed.update(jobId, "linux-test", {
      ...auth,
      commandId: "complete",
      state: "completed",
      result: {
        sourceRevision: cloudInputFixture.sourceRevision,
        headRevision: "b".repeat(40),
        artifacts: [
          {
            kind: artifact.kind,
            storageKey: target.storageKey,
            sha256: artifact.sha256,
            sizeBytes: artifact.sizeBytes,
          },
        ],
      },
    });
    expect(await billed.artifactDownload(userId, jobId, artifact.kind, artifact.name)).toEqual({
      ...artifact,
      storageKey: target.storageKey,
    });
    await expect(
      billed.artifactDownload("another-user", jobId, artifact.kind, artifact.name),
    ).rejects.toMatchObject({ code: "not_found" });
  });

  it("cancels queued work immediately and prevents finalization after running cancellation", async () => {
    const queued = await create();
    expect((await store().cancel(userId, queued.job.jobId)).state).toBe("cancelled");
    await create("running-job");
    const lease = await claim();
    const jobId = lease.job.jobId;
    const auth = credentials(lease);
    await store().update(jobId, "linux-test", { ...auth, commandId: "run", state: "running" });
    await store().update(jobId, "linux-test", {
      ...auth,
      commandId: "finalize",
      state: "finalizing",
    });
    expect((await store().cancel(userId, jobId)).state).toBe("finalizing");
    expect(
      (await store().heartbeat(jobId, "linux-test", auth)).job.cancelRequestedAt,
    ).not.toBeNull();
    await expect(
      store().update(jobId, "linux-test", {
        ...auth,
        commandId: "complete",
        state: "completed",
        result: {
          sourceRevision: cloudInputFixture.sourceRevision,
          headRevision: "b".repeat(40),
          artifacts: [],
        },
      }),
    ).rejects.toMatchObject({ code: "invalid_transition" });
    expect(
      (
        await store().update(jobId, "linux-test", {
          ...auth,
          commandId: "stop",
          state: "cancelled",
        })
      ).state,
    ).toBe("cancelled");
  });

  it("fences expired workers and does not replay commands after a crash", async () => {
    await create();
    const lease = await claim();
    const jobId = lease.job.jobId;
    const auth = credentials(lease);
    await store().update(jobId, "linux-test", { ...auth, commandId: "run", state: "running" });
    await db
      .collection<{ _id: string }>("axle_cloud_jobs")
      .updateOne({ _id: jobId }, { $set: { leaseExpiresAt: new Date(Date.now() - 1000) } });
    await expect(store().heartbeat(jobId, "linux-test", auth)).rejects.toMatchObject({
      code: "lease_lost",
    });
    await store().recover("linux-test");
    expect((await store().get(userId, jobId)).state).toBe("interrupted");
    expect(await store().claim("worker-test", "linux-test")).toBeNull();
    await expect(
      store().update(jobId, "linux-test", { ...auth, commandId: "late", event: { text: "late" } }),
    ).rejects.toMatchObject({ code: "lease_lost" });
  });

  it("caps every event while reserving room for cancellation and terminal cleanup", async () => {
    const base = cloudConfigFixture.environments[0]!;
    const bounded = createCloudJobStore(database.query, {
      ...cloudConfigFixture,
      environments: [{ ...base, limits: { ...base.limits, maxEvents: 10 } }],
    });
    await bounded.create(userId, cloudInputFixture);
    const lease = await claim(bounded);
    const jobId = lease.job.jobId;
    const auth = credentials(lease);
    await bounded.update(jobId, "linux-test", { ...auth, commandId: "run", state: "running" });
    for (let sequence = 0; sequence < 7; sequence++) {
      await bounded.update(jobId, "linux-test", {
        ...auth,
        commandId: `event-${sequence}`,
        event: { sequence },
      });
    }
    await expect(
      bounded.update(jobId, "linux-test", { ...auth, commandId: "overflow", event: {} }),
    ).rejects.toMatchObject({ code: "event_limit_exceeded" });
    await bounded.update(jobId, "linux-test", {
      ...auth,
      commandId: "finalize",
      state: "finalizing",
    });
    await bounded.cancel(userId, jobId);
    expect(
      (
        await bounded.update(jobId, "linux-test", {
          ...auth,
          commandId: "stop",
          state: "cancelled",
        })
      ).lastSequence,
    ).toBe(13);
  });

  it("reserves credits on creation, charges metered minutes at settlement, and refunds the rest", async () => {
    userId = "user-a";
    const billed = billedStore();
    expect((await billed.billing(userId)).account.balance).toBe(120);
    const created = await billed.create(userId, cloudInputFixture);
    expect(created.created).toBe(true);
    expect((await billed.billing(userId)).account.balance).toBe(105);
    const lease = await claim(billed);
    const completed = await finish(billed, lease);
    expect(completed.state).toBe("completed");
    const settled = await billed.billing(userId);
    expect(settled.account.balance).toBe(117);
    expect(settled.entries).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: "monthly_grant", amount: 120 }),
        expect.objectContaining({ kind: "reservation", amount: -15 }),
        expect.objectContaining({ kind: "settlement", amount: 12 }),
      ]),
    );
    expect(
      await db.collection<{ _id: string }>("axle_cloud_jobs").findOne({ _id: lease.job.jobId }),
    ).toMatchObject({
      reservedCredits: 15,
      settledCredits: 3,
    });
  });

  it("releases the full reservation when a queued job is cancelled before any claim", async () => {
    userId = "user-a";
    const billed = billedStore();
    await billed.billing(userId);
    const created = await billed.create(userId, cloudInputFixture);
    await billed.cancel(userId, created.job.jobId);
    const view = await billed.billing(userId);
    expect(view.account.balance).toBe(120);
    expect(view.entries).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: "settlement", amount: 15, jobId: created.job.jobId }),
      ]),
    );
  });

  it("denies creation before it can overdraw an unreservable balance", async () => {
    userId = "user-a";
    const billed = billedStore({ maxDurationSeconds: 18_000 });
    await billed.billing(userId);
    await expect(billed.create(userId, cloudInputFixture)).rejects.toMatchObject({
      code: "insufficient_credits",
    });
    expect((await billed.list(userId)).jobs).toEqual([]);
    expect((await billed.billing(userId)).account.balance).toBe(120);
  });

  it("applies payment webhooks idempotently and grants plan credits once per month", async () => {
    const billed = billedStore();
    const first = await billed.applyWebhookEvent({
      eventId: "evt-1",
      eventType: "collection.succeeded",
      userId: "user-web",
      planId: "pro-plus",
      providerReference: "ref-1",
    });
    expect(first).toEqual({ applied: true, granted: true });
    const duplicate = await billed.applyWebhookEvent({
      eventId: "evt-1",
      eventType: "collection.succeeded",
      userId: "user-web",
      planId: "pro-plus",
      providerReference: "ref-1",
    });
    expect(duplicate).toEqual({ applied: false, granted: false });
    const view = await billed.billing("user-web");
    expect(view.account.planId).toBe("pro-plus");
    expect(view.account.balance).toBe(300);
    expect((await billed.billing("user-web")).account.balance).toBe(300);
    expect(view.entries.filter((entry) => entry.kind === "monthly_grant")).toHaveLength(1);
    expect(view.account.entitlements?.monthlyCredits).toBe(300);
    expect((await billed.grant("user-web", { entryId: "topup-1", amount: 50 })).balance).toBe(350);
    expect((await billed.grant("user-web", { entryId: "topup-1", amount: 50 })).balance).toBe(350);
  });

  it("grants 30-day plan passes that expire and extends active passes idempotently", async () => {
    const billed = billedStore();
    const passUser = "user-pass";
    const subscriptions = db.collection<{
      _id: string;
      planId: string;
      status: string;
      expiresAt?: Date | null;
    }>("axle_billing_subscriptions");
    const passEvent = (eventId: string) => ({
      eventId,
      eventType: "collection.succeeded",
      userId: passUser,
      planId: "pro",
      providerReference: `chg_${eventId}`,
      planPassDays: 30,
    });
    const startedAt = Date.now();
    expect(await billed.applyWebhookEvent(passEvent("evt-pass-1"))).toEqual({
      applied: true,
      granted: true,
    });
    const first = await subscriptions.findOne({ _id: passUser });
    expect(first?.status).toBe("active");
    const firstExpiry = first?.expiresAt?.getTime();
    expect(firstExpiry).toBeTypeOf("number");
    expect(firstExpiry! - startedAt).toBeGreaterThanOrEqual(30 * 86_400_000 - 1_000);
    expect(firstExpiry! - startedAt).toBeLessThanOrEqual(30 * 86_400_000 + 5_000);
    expect((await billed.billing(passUser)).account.planId).toBe("pro");
    expect(await billed.applyWebhookEvent(passEvent("evt-pass-1"))).toEqual({
      applied: false,
      granted: false,
    });
    expect((await subscriptions.findOne({ _id: passUser }))?.expiresAt?.getTime()).toBe(
      firstExpiry,
    );

    expect(await billed.applyWebhookEvent(passEvent("evt-pass-2"))).toEqual({
      applied: true,
      granted: true,
    });
    const extended = await subscriptions.findOne({ _id: passUser });
    expect(extended?.expiresAt?.getTime()).toBeGreaterThan(firstExpiry! + 29 * 86_400_000);

    await subscriptions.updateOne(
      { _id: passUser },
      { $set: { expiresAt: new Date(Date.now() - 1_000) } },
    );
    expect((await billed.billing(passUser)).account.planId).toBe("free");

    expect(
      await billed.applyWebhookEvent({
        eventId: "evt-sub-1",
        eventType: "collection.succeeded",
        userId: passUser,
        planId: "pro",
        providerReference: "chg_sub",
      }),
    ).toEqual({ applied: true, granted: true });
    expect((await subscriptions.findOne({ _id: passUser }))?.expiresAt).toBeNull();
    expect((await billed.billing(passUser)).account.planId).toBe("pro");
  });

  it("starts one run session, bills heartbeat deltas, and stops cleanly", async () => {
    userId = "user-a";
    const billed = billedStore();
    const started = await billed.startRunSession(userId, "session-1");
    expect(started.includedHours).toBe(60);
    expect(started.remainingHours).toBe(60);
    expect(started.topupPricePerHourUsd).toBe(0.5);
    expect(started.activeSession?.sessionId).toBe("session-1");
    await expect(billed.startRunSession(userId, "session-2")).rejects.toMatchObject({
      code: "run_session_active",
    });
    // Only one session may exist; the failed start leaves the first untouched.
    expect((await runHoursAccount(userId))?.activeSession?.sessionId).toBe("session-1");

    const twoMinutesAgo = new Date(Date.now() - 2 * 60_000);
    await setRunSessionActivity(userId, twoMinutesAgo);
    const beat = await billed.heartbeatRunSession(userId, "session-1");
    expect(beat.activeSession?.sessionId).toBe("session-1");
    expect(beat.usedHours).toBeGreaterThan(0.03);
    expect(beat.usedHours).toBeLessThan(0.1);
    expect(beat.remainingHours).toBeLessThan(60);
    expect(beat.remainingHours).toBeGreaterThan(59.9);
    expect(
      (await runHoursAccount(userId))?.activeSession?.lastActivityAt.getTime(),
    ).toBeGreaterThan(twoMinutesAgo.getTime());

    const stopped = await billed.stopRunSession(userId, "session-1");
    expect(stopped.activeSession).toBeNull();
    expect((await runHoursAccount(userId))?.activeSession).toBeNull();
    const stoppedAgain = await billed.stopRunSession(userId, "session-1");
    expect(stoppedAgain.activeSession).toBeNull();
    await expect(billed.heartbeatRunSession(userId, "session-1")).rejects.toMatchObject({
      code: "run_session_not_found",
    });
  });

  it("auto-stops an idle run session after ten minutes without billing reads advancing it", async () => {
    userId = "user-a";
    const billed = billedStore();
    await billed.startRunSession(userId, "session-1");

    const fiveMinutesAgo = new Date(Date.now() - 5 * 60_000);
    await setRunSessionActivity(userId, fiveMinutesAgo);
    const active = await billed.billing(userId);
    expect(active.runHours.activeSession?.sessionId).toBe("session-1");
    expect(active.runHours.activeSession?.lastActivityAt).toBe(fiveMinutesAgo.toISOString());

    await setRunSessionActivity(userId, new Date(Date.now() - 15 * 60_000));
    const first = await billed.billing(userId);
    expect(first.runHours.activeSession).toBeNull();
    expect(first.runHours.usedHours).toBe(0.1667);
    expect(first.runHours.remainingHours).toBe(59.8333);
    expect((await runHoursAccount(userId))?.activeSession).toBeNull();

    // Repeated reads and a late stop do not bill the idle timeout twice.
    const second = await billed.billing(userId);
    expect(second.runHours).toEqual(first.runHours);
    const stopped = await billed.stopRunSession(userId, "session-1");
    expect(stopped).toEqual(first.runHours);
    await expect(billed.heartbeatRunSession(userId, "session-1")).rejects.toMatchObject({
      code: "run_session_not_found",
    });
  });

  it("clamps run time at the monthly cap, persists exhaustion, and blocks new sessions", async () => {
    userId = "user-a";
    const billed = billedStore();
    await billed.startRunSession(userId, "session-1");
    await db.collection<{ _id: string }>("axle_run_hour_accounts").updateOne(
      { _id: userId },
      {
        $set: {
          usedMs: 60 * 3_600_000 - 2 * 60_000,
          extraMs: 0,
          "activeSession.lastActivityAt": new Date(Date.now() - 8 * 60_000),
        },
      },
    );
    await expect(billed.heartbeatRunSession(userId, "session-1")).rejects.toMatchObject({
      code: "run_hours_exhausted",
    });
    const exhausted = await billed.billing(userId);
    expect(exhausted.runHours).toMatchObject({
      includedHours: 60,
      usedHours: 60,
      remainingHours: 0,
      exhausted: true,
      activeSession: null,
    });
    const doc = await runHoursAccount(userId);
    expect(doc).toMatchObject({ usedMs: 60 * 3_600_000, activeSession: null });
    await expect(billed.startRunSession(userId, "session-2")).rejects.toMatchObject({
      code: "run_hours_exhausted",
    });
  });

  it("grants purchased extra run hours idempotently and carries them across months", async () => {
    userId = "user-a";
    const billed = billedStore();
    const topup = {
      eventId: "evt-hours-1",
      eventType: "collection.succeeded",
      userId,
      planId: null,
      providerReference: "chg_hours_1",
      runHoursTopupSeconds: 10 * 3_600,
    };
    expect(await billed.applyWebhookEvent(topup)).toEqual({ applied: true, granted: true });
    expect(await billed.applyWebhookEvent(topup)).toEqual({ applied: false, granted: false });
    const view = await billed.billing(userId);
    expect(view.runHours).toMatchObject({
      includedHours: 60,
      extraHours: 10,
      remainingHours: 70,
      usedHours: 0,
    });

    // Simulate an older usage period: the included hours reset, extra hours remain.
    await db
      .collection<{ _id: string }>("axle_run_hour_accounts")
      .updateOne({ _id: userId }, { $set: { periodMonth: "2020-01", usedMs: 60 * 3_600_000 } });
    const rolled = await billed.billing(userId);
    expect(rolled.runHours).toMatchObject({
      usedHours: 0,
      extraHours: 10,
      remainingHours: 70,
    });
  });

  it("denies run-machine starts to plans without the entitlement", async () => {
    const billed = billedStore();
    await expect(billed.startRunSession("user-b", "session-1")).rejects.toMatchObject({
      code: "run_machine_not_entitled",
    });
    expect(await runHoursAccount("user-b")).toBeNull();
  });

  it("claims schedule slots once, enforces the plan limit, and tags scheduled jobs", async () => {
    const schedules = createCloudScheduleStore(database.query, cloudConfigFixture);
    const saved = await schedules.save(userId, {
      ...cloudScheduleFixture,
      scheduleId: "schedule-1",
    });
    expect(saved.nextRunAt).not.toBeNull();
    const slot = new Date(saved.nextRunAt!);
    const dueAt = new Date(Date.now() - 1_000);
    await database.query("schedule-advance", {
      scheduleId: "schedule-1",
      expectedNextRunAt: slot,
      nextRunAt: dueAt,
    });
    const due = await schedules.due(new Date(), 10);
    expect(due.map((schedule) => schedule.scheduleId)).toContain("schedule-1");
    expect(due.find((schedule) => schedule.scheduleId === "schedule-1")?.userId).toBe(userId);
    const claimed = await Promise.all([
      schedules.advance("schedule-1", dueAt, null),
      schedules.advance("schedule-1", dueAt, null),
    ]);
    expect(claimed.filter(Boolean)).toHaveLength(1);
    await expect(
      database.query("schedule-save", {
        userId,
        schedule: { ...cloudScheduleFixture, scheduleId: "schedule-2" },
        maxSchedules: 1,
        nextRunAt: null,
      }),
    ).rejects.toMatchObject({ code: "schedule_limit_reached" });
    const jobStore = createCloudJobStore(database.query, cloudConfigFixture);
    await jobStore.dispatchScheduled(
      userId,
      { ...cloudInputFixture, commandId: "scheduled-1" },
      "schedule-1",
    );
    const runs = await jobStore.listBySchedule(userId, "schedule-1");
    expect(runs.jobs).toHaveLength(1);
    expect(runs.jobs[0]!.runtimeMode).toBe("full-access");
    expect(runs.jobs[0]!.scheduleId).toBe("schedule-1");
  });
});
