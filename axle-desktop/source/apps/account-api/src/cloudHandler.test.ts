import * as NodeCrypto from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { CloudJob } from "@axle/contracts";
import type { CloudArtifactBucket, CloudArtifactObject } from "./cloudArtifacts.ts";
import { AccountSessionAccessError } from "./errors.ts";
import { createCloudRequestHandler } from "./cloudHandler.ts";
import type { CloudScheduleStore } from "./cloudScheduleStore.ts";
import { CloudJobError, createCloudJobStore } from "./cloudStore.ts";
import {
  billingConfigFixture,
  cloudConfigFixture,
  cloudInputFixture,
  cloudScheduleFixture,
} from "./cloudTestFixtures.ts";

describe("cloud HTTP authorization and routing", () => {
  const query = vi.fn(
    async (_operation: string, _args: Record<string, unknown>): Promise<unknown> => null,
  );
  const touchSession = vi.fn(async () => {});
  let userId: string;
  let handle: ReturnType<typeof createCloudRequestHandler>;
  beforeEach(() => {
    vi.resetAllMocks();
    userId = "user-a";
    handle = createCloudRequestHandler({
      config: cloudConfigFixture,
      store: createCloudJobStore(query, cloudConfigFixture),
      authenticate: async () => ({ userId, sessionId: "session-a" }),
      touchSession,
      corsOrigin: "https://app.invalid",
    });
  });
  const request = (path: string, method = "GET", body?: unknown, token?: string) =>
    handle(
      new Request(`https://account.invalid${path}`, {
        method,
        headers: token ? { authorization: `Bearer ${token}` } : {},
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    );
  it("returns an explicit disabled response without touching account or worker state", async () => {
    handle = createCloudRequestHandler({
      config: null,
      store: null,
      authenticate: vi.fn(),
      touchSession,
      corsOrigin: "*",
    });
    expect((await request("/v1/cloud/jobs", "POST", cloudInputFixture))?.status).toBe(503);
    expect(touchSession).not.toHaveBeenCalled();
  });
  it("preserves unrelated account routing", async () =>
    expect(await request("/v1/account")).toBeNull());
  it("rejects revoked sessions before any job read or mutation", async () => {
    touchSession.mockRejectedValue(new AccountSessionAccessError());
    for (const path of [
      "/v1/cloud/jobs",
      "/v1/cloud/jobs/job-a/events",
      "/v1/cloud/jobs/job-a/cancel",
    ]) {
      expect((await request(path, path.endsWith("cancel") ? "POST" : "GET"))?.status).toBe(401);
    }
    expect(query).not.toHaveBeenCalled();
  });
  it("denies new work without an operator grant, while permitting owner cancellation", async () => {
    userId = "not-entitled";
    expect((await request("/v1/cloud/jobs", "POST", cloudInputFixture))?.status).toBe(403);
    await request("/v1/cloud/jobs/job-a/cancel", "POST");
    expect(query).toHaveBeenCalledExactlyOnceWith("cancel", { userId, jobId: "job-a" });
  });
  it("passes only verified ownership to reads and cursor replay", async () => {
    await request("/v1/cloud/jobs/job-a/events?after=12&limit=50");
    expect(query).toHaveBeenCalledWith("events", {
      userId: "user-a",
      jobId: "job-a",
      after: 12,
      limit: 50,
    });
    expect((await request("/v1/cloud/jobs/job-a/events?after=-1"))?.status).toBe(400);
  });
  it("does not disclose whether another account owns a job", async () => {
    query.mockRejectedValue(new CloudJobError("not_found"));
    const response = await request("/v1/cloud/jobs/job-b");
    expect(response?.status).toBe(404);
    expect(await response?.json()).toEqual({ error: "not_found" });
  });
  it("rejects user tokens and workers outside their environment grant", async () => {
    expect(
      (
        await request(
          "/v1/cloud-workers/linux-test/claim",
          "POST",
          { workerId: "worker-test" },
          "user-jwt",
        )
      )?.status,
    ).toBe(401);
    expect(
      (
        await request(
          "/v1/cloud-workers/another/claim",
          "POST",
          { workerId: "worker-test" },
          cloudConfigFixture.workers[0]!.token,
        )
      )?.status,
    ).toBe(403);
    expect(query).not.toHaveBeenCalled();
  });
  it("uses trusted worker identity and returns no lease for an empty queue", async () => {
    query.mockResolvedValue(null);
    expect(
      (
        await request(
          "/v1/cloud-workers/linux-test/claim",
          "POST",
          { workerId: "worker-test" },
          cloudConfigFixture.workers[0]!.token,
        )
      )?.status,
    ).toBe(204);
    expect(query).toHaveBeenCalledWith(
      "claim",
      expect.objectContaining({ workerId: "worker-test", environmentId: "linux-test" }),
    );
    expect(touchSession).not.toHaveBeenCalled();
  });
  it("stores a verified worker artifact in R2 and serves it back to its owner", async () => {
    const objects = new Map<string, Uint8Array>();
    const bucket: CloudArtifactBucket = {
      put: async (key, value) => {
        if (value instanceof ReadableStream) {
          objects.set(key, new Uint8Array(await new Response(value).arrayBuffer()));
          return;
        }
        objects.set(key, new Uint8Array(value));
      },
      get: async (key): Promise<CloudArtifactObject | null> => {
        const value = objects.get(key);
        if (!value) return null;
        const body = new ArrayBuffer(value.byteLength);
        new Uint8Array(body).set(value);
        return {
          body: new Blob([body]).stream(),
          size: value.byteLength,
          httpMetadata: { contentType: "text/x-diff; charset=utf-8" },
        };
      },
      delete: async (key) => {
        objects.delete(key);
      },
    };
    handle = createCloudRequestHandler({
      config: cloudConfigFixture,
      store: createCloudJobStore(query, cloudConfigFixture),
      storage: bucket,
      authenticate: async () => ({ userId, sessionId: "session-a" }),
      touchSession,
      corsOrigin: "https://app.invalid",
    });
    const bytes = new TextEncoder().encode("diff --git a/file b/file\n+change\n");
    const sha256 = NodeCrypto.createHash("sha256").update(bytes).digest("hex");
    const storageKey = "jobs/job-a/diff/changes.diff";
    query.mockImplementation(async (operation: string) => {
      if (operation === "artifact-authorize") return { userId };
      if (operation === "storage-reserve" || operation === "storage-commit")
        return { committed: true };
      if (operation === "artifact-download")
        return {
          kind: "diff",
          name: "changes.diff",
          storageKey,
          sha256,
          sizeBytes: bytes.byteLength,
        };
      return null;
    });
    const upload = await handle(
      new Request("https://account.invalid/v1/cloud-workers/linux-test/jobs/job-a/artifacts", {
        method: "POST",
        headers: {
          authorization: `Bearer ${cloudConfigFixture.workers[0]!.token}`,
          "x-axle-worker-id": "worker-test",
          "x-axle-lease-token": "lease-capability",
          "x-axle-generation": "1",
          "x-axle-artifact-kind": "diff",
          "x-axle-artifact-name": "changes.diff",
          "x-axle-artifact-size-bytes": String(bytes.byteLength),
          "x-axle-artifact-sha256": sha256,
        },
        body: bytes,
      }),
    );
    expect(upload?.status).toBe(201);
    expect(await upload?.json()).toEqual({
      storageKey,
      sha256,
      sizeBytes: bytes.byteLength,
    });
    expect(query).toHaveBeenCalledWith(
      "storage-reserve",
      expect.objectContaining({
        userId,
        jobId: "job-a",
        storageKey,
        sha256,
        sizeBytes: bytes.byteLength,
        quotaBytes: null,
      }),
    );
    expect(objects.get(storageKey)).toEqual(bytes);

    const download = await handle(
      new Request("https://account.invalid/v1/cloud/jobs/job-a/artifacts/diff/changes.diff"),
    );
    expect(download?.status).toBe(200);
    expect(download?.headers.get("x-axle-artifact-sha256")).toBe(sha256);
    expect(download?.headers.get("content-disposition")).toBe(
      'attachment; filename="changes.diff"',
    );
    expect(new Uint8Array(await download!.arrayBuffer())).toEqual(bytes);
    expect(touchSession).toHaveBeenCalled();
  });
  it("rejects artifact bytes that do not match the worker manifest and rolls back the upload", async () => {
    const bucket: CloudArtifactBucket = {
      put: vi.fn(async (_key, value) => {
        await new Response(value).arrayBuffer();
      }),
      get: vi.fn(),
      delete: vi.fn(async () => {}),
    };
    handle = createCloudRequestHandler({
      config: cloudConfigFixture,
      store: createCloudJobStore(query, cloudConfigFixture),
      storage: bucket,
      authenticate: async () => ({ userId, sessionId: "session-a" }),
      touchSession,
      corsOrigin: "https://app.invalid",
    });
    query.mockImplementation(async (operation: string) => {
      if (operation === "artifact-authorize") return { userId };
      if (operation === "storage-reserve") return { alreadyCommitted: false };
      return null;
    });
    const response = await handle(
      new Request("https://account.invalid/v1/cloud-workers/linux-test/jobs/job-a/artifacts", {
        method: "POST",
        headers: {
          authorization: `Bearer ${cloudConfigFixture.workers[0]!.token}`,
          "x-axle-worker-id": "worker-test",
          "x-axle-lease-token": "lease-capability",
          "x-axle-generation": "1",
          "x-axle-artifact-kind": "diff",
          "x-axle-artifact-name": "changes.diff",
          "x-axle-artifact-size-bytes": String(new TextEncoder().encode("tampered").byteLength),
          "x-axle-artifact-sha256": "a".repeat(64),
        },
        body: "tampered",
      }),
    );
    expect(response?.status).toBe(400);
    expect(await response?.json()).toEqual({ error: "invalid_artifact" });
    expect(bucket.put).toHaveBeenCalledOnce();
    expect(bucket.delete).toHaveBeenCalledWith("jobs/job-a/diff/changes.diff");
    expect(query).toHaveBeenCalledWith("storage-abort", {
      storageKey: "jobs/job-a/diff/changes.diff",
    });
  });
  const uploadRequest = (body: string) =>
    new Request("https://account.invalid/v1/cloud-workers/linux-test/jobs/job-a/artifacts", {
      method: "POST",
      headers: {
        authorization: `Bearer ${cloudConfigFixture.workers[0]!.token}`,
        "x-axle-worker-id": "worker-test",
        "x-axle-lease-token": "lease-capability",
        "x-axle-generation": "1",
        "x-axle-artifact-kind": "diff",
        "x-axle-artifact-name": "changes.diff",
        "x-axle-artifact-size-bytes": String(new TextEncoder().encode(body).byteLength),
        "x-axle-artifact-sha256": NodeCrypto.createHash("sha256").update(body).digest("hex"),
      },
      body,
    });
  it("hands R2 a stream of known length, which it requires", async () => {
    const known = new WeakMap<object, number>();
    vi.stubGlobal(
      "FixedLengthStream",
      class extends TransformStream<Uint8Array, Uint8Array> {
        constructor(length: number) {
          super();
          known.set(this.readable, length);
        }
      },
    );
    try {
      const bucket: CloudArtifactBucket = {
        put: vi.fn(async (_key, value) => {
          if (known.get(value) !== 6) throw new TypeError("must have a known length");
          await new Response(value).arrayBuffer();
        }),
        get: vi.fn(),
        delete: vi.fn(async () => {}),
      };
      handle = createCloudRequestHandler({
        config: cloudConfigFixture,
        store: createCloudJobStore(query, cloudConfigFixture),
        storage: bucket,
        authenticate: async () => ({ userId, sessionId: "session-a" }),
        touchSession,
        corsOrigin: "https://app.invalid",
      });
      query.mockImplementation(async (operation: string) =>
        operation === "artifact-authorize" ? { userId } : { alreadyCommitted: false },
      );
      expect((await handle(uploadRequest("change")))?.status).toBe(201);
    } finally {
      vi.unstubAllGlobals();
    }
  });
  it("acknowledges a replayed upload without touching the committed object", async () => {
    const bucket: CloudArtifactBucket = {
      put: vi.fn(async () => {
        throw new Error("R2 unavailable");
      }),
      get: vi.fn(),
      delete: vi.fn(async () => {}),
    };
    handle = createCloudRequestHandler({
      config: cloudConfigFixture,
      store: createCloudJobStore(query, cloudConfigFixture),
      storage: bucket,
      authenticate: async () => ({ userId, sessionId: "session-a" }),
      touchSession,
      corsOrigin: "https://app.invalid",
    });
    query.mockImplementation(async (operation: string) =>
      operation === "artifact-authorize" ? { userId } : { alreadyCommitted: true },
    );
    const response = await handle(uploadRequest("change"));
    expect(response?.status).toBe(201);
    expect(await response?.json()).toMatchObject({
      storageKey: "jobs/job-a/diff/changes.diff",
      sizeBytes: 6,
    });
    expect(bucket.put).not.toHaveBeenCalled();
    expect(bucket.delete).not.toHaveBeenCalled();
  });
  it("rejects an artifact upload without an explicit byte count before reserving storage", async () => {
    const bucket: CloudArtifactBucket = {
      put: vi.fn(),
      get: vi.fn(),
      delete: vi.fn(),
    };
    handle = createCloudRequestHandler({
      config: cloudConfigFixture,
      store: createCloudJobStore(query, cloudConfigFixture),
      storage: bucket,
      authenticate: async () => ({ userId, sessionId: "session-a" }),
      touchSession,
      corsOrigin: "https://app.invalid",
    });
    const response = await handle(
      new Request("https://account.invalid/v1/cloud-workers/linux-test/jobs/job-a/artifacts", {
        method: "POST",
        headers: {
          authorization: `Bearer ${cloudConfigFixture.workers[0]!.token}`,
          "x-axle-worker-id": "worker-test",
          "x-axle-lease-token": "lease-capability",
          "x-axle-generation": "1",
          "x-axle-artifact-kind": "diff",
          "x-axle-artifact-name": "changes.diff",
          "x-axle-artifact-sha256": "a".repeat(64),
        },
        body: "tampered",
      }),
    );
    expect(response?.status).toBe(400);
    expect(await response?.json()).toEqual({ error: "invalid_artifact" });
    expect(query).not.toHaveBeenCalled();
    expect(bucket.put).not.toHaveBeenCalled();
  });
  it("maps lease loss to conflict and rejects missing fencing fields", async () => {
    const body = { workerId: "worker-test", leaseToken: "private-capability", generation: 1 };
    query.mockRejectedValue(new CloudJobError("lease_lost"));
    expect(
      (
        await request(
          "/v1/cloud-workers/linux-test/jobs/job-a/heartbeat",
          "POST",
          body,
          cloudConfigFixture.workers[0]!.token,
        )
      )?.status,
    ).toBe(409);
    query.mockClear();
    expect(
      (
        await request(
          "/v1/cloud-workers/linux-test/jobs/job-a/heartbeat",
          "POST",
          { workerId: "worker-test" },
          cloudConfigFixture.workers[0]!.token,
        )
      )?.status,
    ).toBe(400);
    expect(query).not.toHaveBeenCalled();
  });
  it("serves a safe environment catalog for job and schedule pickers", async () => {
    const response = await request("/v1/cloud/environments");
    expect(response?.status).toBe(200);
    const payload = await response?.json();
    expect(payload).toEqual({
      environments: [
        {
          environmentId: "linux-test",
          repositoryHosts: ["github.com"],
          providerModels: [{ providerInstanceId: "axle", model: "configured-model" }],
        },
      ],
    });
    expect(JSON.stringify(payload)).not.toContain(cloudConfigFixture.workers[0]!.token);
    expect(touchSession).toHaveBeenCalled();
  });
  it("rejects malformed source refs before resolving them", async () => {
    expect(
      (
        await request("/v1/cloud/jobs", "POST", {
          ...cloudInputFixture,
          sourceRevision: "not a ref",
        })
      )?.status,
    ).toBe(400);
  });
  it("resolves a branch to a pinned commit before persisting the job", async () => {
    const resolve = vi.fn(async () => "b".repeat(40));
    handle = createCloudRequestHandler({
      config: cloudConfigFixture,
      store: createCloudJobStore(query, cloudConfigFixture),
      revisions: { resolve },
      authenticate: async () => ({ userId, sessionId: "session-a" }),
      touchSession,
      corsOrigin: "https://app.invalid",
    });
    query.mockImplementation(async (operation: string) =>
      operation === "create" ? { job: {}, created: true } : null,
    );
    const response = await request("/v1/cloud/jobs", "POST", {
      ...cloudInputFixture,
      sourceRevision: "main",
    });
    expect(response?.status).toBe(201);
    expect(resolve).toHaveBeenCalledWith(cloudInputFixture.repositoryUrl, "main");
    expect(query).toHaveBeenCalledWith(
      "create",
      expect.objectContaining({
        input: expect.objectContaining({ sourceRevision: "b".repeat(40) }),
      }),
    );
  });
  it("reports source_revision_unavailable when no GitHub resolver is configured", async () => {
    const response = await request("/v1/cloud/jobs", "POST", {
      ...cloudInputFixture,
      sourceRevision: "main",
    });
    expect(response?.status).toBe(409);
    expect(await response?.json()).toEqual({ error: "source_revision_unavailable" });
  });
  it("keeps SQL errors and secrets out of responses", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    query.mockRejectedValue(new Error("postgresql://secret:password@private-host"));
    const response = await request("/v1/cloud/jobs");
    expect(response?.status).toBe(500);
    expect(await response?.json()).toEqual({ error: "internal_error" });
    expect(JSON.stringify(log.mock.calls)).not.toContain("password");
    log.mockRestore();
  });
  it("serves the caller's own billing view and refuses grants without an operator token", async () => {
    query.mockImplementation(async (operation: string) =>
      operation === "billing"
        ? {
            account: { planId: "operator", balance: 0, updatedAt: "2026-01-01T00:00:00.000Z" },
            entries: [],
          }
        : null,
    );
    const response = await request("/v1/cloud/billing");
    expect(response?.status).toBe(200);
    expect(await response?.json()).toMatchObject({
      account: { planId: "operator", entitlements: null },
    });
    expect(query).toHaveBeenCalledWith("billing", {
      userId: "user-a",
      planId: "operator",
      monthlyCredits: 0,
      monthlyRunHours: 0,
      runHoursTopupPriceUsd: 0,
    });
    expect(
      (
        await request("/v1/cloud/credits/grant", "POST", {
          userId: "user-a",
          entryId: "top-up-1",
          amount: 5,
        })
      )?.status,
    ).toBe(403);
    expect(query).not.toHaveBeenCalledWith("grant", expect.anything());
  });
  it("grants credits only with the configured operator token after body validation", async () => {
    const admin = billingConfigFixture.adminToken!;
    handle = createCloudRequestHandler({
      config: cloudConfigFixture,
      billing: billingConfigFixture,
      store: createCloudJobStore(query, cloudConfigFixture, billingConfigFixture),
      authenticate: async () => ({ userId, sessionId: "session-a" }),
      touchSession,
      corsOrigin: "https://app.invalid",
    });
    const grant = (body: unknown, token: string) =>
      handle(
        new Request("https://account.invalid/v1/cloud/credits/grant", {
          method: "POST",
          headers: { "x-axle-admin": token },
          body: JSON.stringify(body),
        }),
      );
    expect((await grant({ userId: "user-a", entryId: "top-up-1" }, admin))?.status).toBe(400);
    expect(
      (
        await grant(
          { userId: "user-a", entryId: "top-up-1", amount: 5 },
          "wrong-token-wrong-token-wrong-token",
        )
      )?.status,
    ).toBe(403);
    expect((await grant({ userId: "user-a", entryId: "top-up-1", amount: 5 }, admin))?.status).toBe(
      200,
    );
    expect(query).toHaveBeenCalledWith(
      "grant",
      expect.objectContaining({
        userId: "user-a",
        entryId: "top-up-1",
        amount: 5,
        planId: "pro",
        monthlyCredits: 120,
      }),
    );
    expect(touchSession).not.toHaveBeenCalled();
  });
  it("maps entitlement and credit failures to client-visible statuses", async () => {
    query.mockRejectedValue(new CloudJobError("insufficient_credits"));
    expect((await request("/v1/cloud/jobs", "POST", cloudInputFixture))?.status).toBe(402);
    query.mockRejectedValue(new CloudJobError("credit_account_missing"));
    expect((await request("/v1/cloud/jobs", "POST", cloudInputFixture))?.status).toBe(402);
    query.mockRejectedValue(new CloudJobError("cloud_not_entitled"));
    expect((await request("/v1/cloud/jobs", "POST", cloudInputFixture))?.status).toBe(403);
  });
  it("serves run-session start, activity, and stop for allowed users", async () => {
    handle = createCloudRequestHandler({
      config: cloudConfigFixture,
      billing: billingConfigFixture,
      store: createCloudJobStore(query, cloudConfigFixture, billingConfigFixture),
      authenticate: async () => ({ userId, sessionId: "session-a" }),
      touchSession,
      corsOrigin: "https://app.invalid",
    });
    const summary = {
      includedHours: 60,
      usedHours: 0,
      remainingHours: 60,
      extraHours: 0,
      warning: false,
      exhausted: false,
      resetsAt: "2026-12-01T00:00:00.000Z",
      topupPricePerHourUsd: 0.5,
      activeSession: null,
    };
    query.mockImplementation(async (operation: string) =>
      operation.startsWith("run-session-") ? summary : null,
    );
    for (const [action, operation] of [
      ["start", "run-session-start"],
      ["activity", "run-session-activity"],
      ["stop", "run-session-stop"],
    ] as const) {
      const response = await request(`/v1/cloud/run/${action}`, "POST", {
        sessionId: "session-1",
      });
      expect(response?.status).toBe(200);
      expect(await response?.json()).toEqual(summary);
      expect(query).toHaveBeenCalledWith(operation, {
        userId: "user-a",
        sessionId: "session-1",
        monthlyRunHours: 60,
        runHoursTopupPriceUsd: 0.5,
      });
    }
    expect((await request("/v1/cloud/run/start", "GET"))?.status).toBe(404);
    expect((await request("/v1/cloud/run/start", "POST", {}))?.status).toBe(400);
    expect((await request("/v1/cloud/run/start", "POST", { sessionId: "bad id" }))?.status).toBe(
      400,
    );
  });
  it("denies run-session routes to users outside the allowlist and maps domain errors", async () => {
    handle = createCloudRequestHandler({
      config: cloudConfigFixture,
      billing: billingConfigFixture,
      store: createCloudJobStore(query, cloudConfigFixture, billingConfigFixture),
      authenticate: async () => ({ userId, sessionId: "session-a" }),
      touchSession,
      corsOrigin: "https://app.invalid",
    });
    userId = "user-b";
    const denied = await request("/v1/cloud/run/start", "POST", { sessionId: "session-1" });
    expect(denied?.status).toBe(403);
    expect(await denied?.json()).toEqual({ error: "cloud_access_denied" });
    expect(query).not.toHaveBeenCalledWith("run-session-start", expect.anything());
    userId = "user-a";
    for (const [code, status] of [
      ["run_session_active", 409],
      ["run_hours_exhausted", 402],
      ["run_machine_not_entitled", 403],
      ["run_session_not_found", 404],
    ] as const) {
      query.mockRejectedValueOnce(new CloudJobError(code));
      const response = await request("/v1/cloud/run/start", "POST", { sessionId: "session-1" });
      expect(response?.status).toBe(status);
      expect(await response?.json()).toEqual({ error: code });
    }
  });
});

describe("cloud schedule HTTP routing", () => {
  const query = vi.fn(async () => null);
  const touchSession = vi.fn(async () => {});
  const scheduleView = {
    ...cloudScheduleFixture,
    sourceRevision: null,
    nextRunAt: null,
    lastJobId: null,
    lastError: null,
    createdAt: "2026-10-18T00:00:00.000Z",
    updatedAt: "2026-10-18T00:00:00.000Z",
  };
  const schedules = {
    list: vi.fn(async () => ({ schedules: [scheduleView] })),
    get: vi.fn(async () => scheduleView),
    save: vi.fn(async () => scheduleView),
    remove: vi.fn(async () => true),
    due: vi.fn(async () => []),
    advance: vi.fn(async () => true),
    recordResult: vi.fn(async () => {}),
  } as unknown as CloudScheduleStore;
  const runSchedule = vi.fn(
    async (): Promise<CloudJob> => ({ jobId: "job-a" }) as unknown as CloudJob,
  );
  let userId: string;
  let handle: ReturnType<typeof createCloudRequestHandler>;
  beforeEach(() => {
    vi.resetAllMocks();
    userId = "user-a";
    handle = createCloudRequestHandler({
      config: cloudConfigFixture,
      store: createCloudJobStore(query, cloudConfigFixture),
      schedules,
      runSchedule,
      authenticate: async () => ({ userId, sessionId: "session-a" }),
      touchSession,
      corsOrigin: "https://app.invalid",
    });
  });
  const request = (path: string, method = "GET", body?: unknown) =>
    handle(
      new Request(`https://account.invalid${path}`, {
        method,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    );

  it("lists schedules for the authenticated owner", async () => {
    const response = await request("/v1/cloud/schedules");
    expect(response?.status).toBe(200);
    expect(await response?.json()).toEqual({ schedules: [scheduleView] });
    expect(schedules.list).toHaveBeenCalledWith("user-a");
  });

  it("saves a validated schedule for an allowed operator user", async () => {
    const response = await request("/v1/cloud/schedules", "POST", cloudScheduleFixture);
    expect(response?.status).toBe(200);
    expect(schedules.save).toHaveBeenCalledWith("user-a", cloudScheduleFixture);
  });

  it("rejects schedule bodies that fail contract validation", async () => {
    expect((await request("/v1/cloud/schedules", "POST", { title: "incomplete" }))?.status).toBe(
      400,
    );
    expect(schedules.save).not.toHaveBeenCalled();
  });

  it("denies schedule mutations without an operator grant", async () => {
    userId = "user-b";
    expect((await request("/v1/cloud/schedules", "POST", cloudScheduleFixture))?.status).toBe(403);
    expect((await request("/v1/cloud/schedules/schedule-1/run", "POST", undefined))?.status).toBe(
      403,
    );
    expect(schedules.save).not.toHaveBeenCalled();
    expect(runSchedule).not.toHaveBeenCalled();
  });

  it("removes a schedule and reports whether it was deleted", async () => {
    const response = await request("/v1/cloud/schedules/schedule-1", "DELETE");
    expect(response?.status).toBe(200);
    expect(await response?.json()).toEqual({ deleted: true });
    expect(schedules.remove).toHaveBeenCalledWith("user-a", "schedule-1");
  });

  it("dispatches a manual run through the runner", async () => {
    const response = await request("/v1/cloud/schedules/schedule-1/run", "POST", undefined);
    expect(response?.status).toBe(200);
    expect(await response?.json()).toEqual({ jobId: "job-a" });
    expect(runSchedule).toHaveBeenCalledWith("user-a", "schedule-1");
  });

  it("lists runs for a schedule under the verified owner", async () => {
    await request("/v1/cloud/schedules/schedule-1/runs");
    expect(query).toHaveBeenCalledWith("list-by-schedule", {
      userId: "user-a",
      scheduleId: "schedule-1",
    });
  });

  it("returns disabled for schedule routes when the control plane has no schedule store", async () => {
    handle = createCloudRequestHandler({
      config: cloudConfigFixture,
      store: createCloudJobStore(query, cloudConfigFixture),
      authenticate: async () => ({ userId: "user-a", sessionId: "session-a" }),
      touchSession,
      corsOrigin: "https://app.invalid",
    });
    expect((await request("/v1/cloud/schedules"))?.status).toBe(503);
  });
});
