// @effect-diagnostics nodeBuiltinImport:off globalConsole:off
import * as NodeCrypto from "node:crypto";
import * as Schema from "effect/Schema";

import {
  CloudJobCreateInput,
  CloudJobResponseInput,
  CloudRunSessionInput,
  CloudScheduleInput,
  CloudWorkerClaimInput,
  CloudWorkerLeaseInput,
  CloudWorkerUpdateInput,
} from "@axle/contracts";
import type { CloudJob } from "@axle/contracts";
import { AccountAuthenticationError, type AccountPrincipal } from "./auth.ts";
import {
  CLOUD_ARTIFACT_MAX_BYTES,
  cloudArtifactContentType,
  withKnownLength,
  type CloudArtifactBucket,
  type CloudArtifactKind,
} from "./cloudArtifacts.ts";
import { AccountSessionAccessError } from "./errors.ts";
import type { CloudConfig } from "./cloudConfig.ts";
import type { BillingConfig } from "./billingConfig.ts";
import type { CloudRevisionResolver } from "./cloudRevision.ts";
import type { CloudScheduleStore } from "./cloudScheduleStore.ts";
import { CloudJobError, type CloudJobStore } from "./cloudStore.ts";

const PINNED_REVISION = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u;
const decodeCreate = Schema.decodeUnknownSync(CloudJobCreateInput);
const decodeSchedule = Schema.decodeUnknownSync(CloudScheduleInput);
const decodeResponse = Schema.decodeUnknownSync(CloudJobResponseInput);
const decodeRunSession = Schema.decodeUnknownSync(CloudRunSessionInput);
const decodeClaim = Schema.decodeUnknownSync(CloudWorkerClaimInput);
const decodeLease = Schema.decodeUnknownSync(CloudWorkerLeaseInput);
const decodeUpdate = Schema.decodeUnknownSync(CloudWorkerUpdateInput);

export function createCloudRequestHandler(options: {
  config: CloudConfig | null;
  store: CloudJobStore | null;
  schedules?: CloudScheduleStore | null;
  billing?: BillingConfig | null;
  /** Dispatches a manual run; ownership is enforced by the runner. */
  runSchedule?: ((userId: string, scheduleId: string) => Promise<CloudJob>) | null;
  /** Resolves branch/tag job sources to the commit a worker checks out. */
  revisions?: CloudRevisionResolver | null;
  /** R2 bucket for verified cloud artifacts. Cloud routes remain usable for metadata without it. */
  storage?: CloudArtifactBucket | null;
  authenticate: (request: Request) => Promise<AccountPrincipal>;
  touchSession: (principal: AccountPrincipal) => Promise<void>;
  corsOrigin: string;
}) {
  const headers = {
    "access-control-allow-origin": options.corsOrigin,
    "access-control-allow-headers":
      "authorization, content-type, x-axle-admin, x-axle-worker-id, x-axle-lease-token, x-axle-generation, x-axle-artifact-kind, x-axle-artifact-name, x-axle-artifact-size-bytes, x-axle-artifact-sha256",
    "access-control-allow-methods": "GET, POST, DELETE, OPTIONS",
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  };
  const json = (status: number, payload: unknown) =>
    new Response(payload === null ? null : JSON.stringify(payload), { status, headers });
  const authorizeWorker = (
    environmentId: string,
    workerId: string,
    suppliedToken: string,
  ): boolean => {
    const worker = options.config?.workers.find((entry) => entry.workerId === workerId);
    if (
      !worker ||
      !NodeCrypto.timingSafeEqual(
        NodeCrypto.createHash("sha256").update(worker.token).digest(),
        NodeCrypto.createHash("sha256").update(suppliedToken).digest(),
      )
    )
      throw new AccountAuthenticationError();
    return worker.environmentIds.includes(environmentId);
  };
  return async (request: Request): Promise<Response | null> => {
    const url = new URL(request.url);
    const workerRoute = url.pathname.startsWith("/v1/cloud-workers/");
    if (!workerRoute && !url.pathname.startsWith("/v1/cloud/")) return null;
    if (request.method === "OPTIONS") return json(204, null);
    const { config, store } = options;
    if (!config || !store) return json(503, { error: "cloud_not_configured" });
    try {
      if (workerRoute) {
        const artifactRoute =
          /^\/v1\/cloud-workers\/([a-zA-Z0-9_-]+)\/jobs\/([a-zA-Z0-9_-]+)\/artifacts$/u.exec(
            url.pathname,
          );
        if (artifactRoute) {
          if (request.method !== "POST") return json(404, { error: "not_found" });
          const environmentId = artifactRoute[1]!;
          const jobId = artifactRoute[2]!;
          const workerId = request.headers.get("x-axle-worker-id") ?? "";
          const suppliedToken =
            /^Bearer ([^\s]+)$/iu.exec(request.headers.get("authorization") ?? "")?.[1] ?? "";
          if (!authorizeWorker(environmentId, workerId, suppliedToken))
            return json(403, { error: "forbidden" });
          const storage = options.storage;
          if (!storage) return json(503, { error: "cloud_storage_not_configured" });
          const artifact = artifactHeaders(request);
          const lease = parse(decodeLease, {
            workerId,
            leaseToken: request.headers.get("x-axle-lease-token") ?? "",
            generation: Number(request.headers.get("x-axle-generation") ?? ""),
          });
          const target = await store.authorizeArtifactUpload({
            jobId,
            environmentId,
            ...lease,
            artifact: {
              kind: artifact.kind,
              name: artifact.name,
              sha256: artifact.sha256,
              sizeBytes: artifact.sizeBytes,
            },
          });
          // A worker that lost our response retries. Rewriting the object would
          // let a failed retry roll back bytes that are already committed.
          if (target.alreadyCommitted) {
            return json(201, {
              storageKey: target.storageKey,
              sha256: target.sha256,
              sizeBytes: target.sizeBytes,
            });
          }
          const body = request.body;
          if (!body) throw new CloudJobError("invalid_artifact");
          const verified = verifyArtifactStream(body, artifact.sizeBytes);
          const putResult = await storage
            .put(target.storageKey, withKnownLength(verified.body, target.sizeBytes), {
              customMetadata: {
                userId: target.userId,
                jobId,
                kind: target.kind,
                sha256: artifact.sha256,
                sizeBytes: String(target.sizeBytes),
              },
              httpMetadata: { contentType: cloudArtifactContentType(target.kind) },
            })
            .then(
              () => null,
              (error: unknown) => error,
            );
          if (putResult !== null) {
            await storage.delete(target.storageKey).catch(() => undefined);
            await store.abortArtifactUpload(target.storageKey).catch(() => undefined);
            const verificationError = verified.error();
            if (verificationError) throw verificationError;
            throw new CloudJobError("storage_unavailable");
          }
          if (verified.sha256() !== artifact.sha256) {
            await storage.delete(target.storageKey).catch(() => undefined);
            await store.abortArtifactUpload(target.storageKey).catch(() => undefined);
            throw new CloudJobError("invalid_artifact");
          }
          try {
            await store.commitArtifactUpload(target);
          } catch (error) {
            await storage.delete(target.storageKey).catch(() => undefined);
            await store.abortArtifactUpload(target.storageKey).catch(() => undefined);
            throw error;
          }
          return json(201, {
            storageKey: target.storageKey,
            sha256: target.sha256,
            sizeBytes: target.sizeBytes,
          });
        }
        const route =
          /^\/v1\/cloud-workers\/([a-zA-Z0-9_-]+)\/(claim|recover|jobs\/([a-zA-Z0-9_-]+)\/(heartbeat|update))$/u.exec(
            url.pathname,
          );
        if (!route || request.method !== "POST") return json(404, { error: "not_found" });
        const environmentId = route[1]!;
        const body = await readJson(request);
        const workerId = typeof body.workerId === "string" ? body.workerId : "";
        const token =
          /^Bearer ([^\s]+)$/iu.exec(request.headers.get("authorization") ?? "")?.[1] ?? "";
        if (!authorizeWorker(environmentId, workerId, token))
          return json(403, { error: "forbidden" });
        if (route[2] === "claim" || route[2] === "recover") {
          parse(decodeClaim, { workerId, environmentId });
          if (route[2] === "recover") {
            await store.recover(environmentId);
            return json(200, { recovered: true });
          }
          const lease = await store.claim(workerId, environmentId);
          return json(lease ? 200 : 204, lease);
        }
        const jobId = route[3]!;
        if (route[4] === "heartbeat")
          return json(200, await store.heartbeat(jobId, environmentId, parse(decodeLease, body)));
        return json(200, await store.update(jobId, environmentId, parse(decodeUpdate, body)));
      }

      if (url.pathname === "/v1/cloud/credits/grant") {
        if (request.method !== "POST") return json(404, { error: "not_found" });
        const adminToken = options.billing?.adminToken ?? "";
        const supplied = request.headers.get("x-axle-admin") ?? "";
        if (
          adminToken.length === 0 ||
          !NodeCrypto.timingSafeEqual(
            NodeCrypto.createHash("sha256").update(adminToken).digest(),
            NodeCrypto.createHash("sha256").update(supplied).digest(),
          )
        )
          return json(403, { error: "forbidden" });
        const grant = parseGrant(await readJson(request));
        return json(200, {
          userId: grant.userId,
          entryId: grant.entryId,
          ...(await store.grant(grant.userId, grant)),
        });
      }

      const principal = await options.authenticate(request);
      // Preserve account revocation checks for every protected cloud operation.
      await options.touchSession(principal);
      if (url.pathname === "/v1/cloud/environments" && request.method === "GET") {
        return json(200, {
          environments: config.environments.map((environment) => ({
            environmentId: environment.environmentId,
            repositoryHosts: environment.repositoryHosts,
            providerModels: environment.providerModels,
          })),
        });
      }
      const baseRoute = url.pathname === "/v1/cloud/jobs";
      if (url.pathname === "/v1/cloud/billing" && request.method === "GET") {
        return json(200, await store.billing(principal.userId));
      }
      const downloadRoute =
        /^\/v1\/cloud\/jobs\/([a-zA-Z0-9_-]+)\/artifacts\/(diff|git-bundle|log)\/([A-Za-z0-9][A-Za-z0-9._-]{0,127})$/u.exec(
          url.pathname,
        );
      if (downloadRoute && request.method === "GET") {
        const storage = options.storage;
        if (!storage) return json(503, { error: "cloud_storage_not_configured" });
        const artifact = await store.artifactDownload(
          principal.userId,
          downloadRoute[1]!,
          downloadRoute[2] as CloudArtifactKind,
          downloadRoute[3]!,
        );
        const object = await storage.get(artifact.storageKey);
        if (!object || object.size !== artifact.sizeBytes)
          throw new CloudJobError("artifact_unavailable");
        return new Response(object.body, {
          status: 200,
          headers: {
            "access-control-allow-origin": options.corsOrigin,
            "access-control-expose-headers": "content-disposition, x-axle-artifact-sha256",
            "cache-control": "private, no-store",
            "content-disposition": `attachment; filename="${downloadRoute[3]!}"`,
            "content-length": String(artifact.sizeBytes),
            "content-type":
              object.httpMetadata?.contentType ?? cloudArtifactContentType(artifact.kind),
            "x-content-type-options": "nosniff",
            "x-axle-artifact-sha256": artifact.sha256,
          },
        });
      }
      const runRoute = /^\/v1\/cloud\/run\/(start|activity|stop)$/u.exec(url.pathname);
      if (runRoute) {
        if (request.method !== "POST") return json(404, { error: "not_found" });
        if (!config.allowedUserIds.includes(principal.userId))
          return json(403, { error: "cloud_access_denied" });
        const input = parse(decodeRunSession, await readJson(request));
        if (runRoute[1] === "start")
          return json(200, await store.startRunSession(principal.userId, input.sessionId));
        if (runRoute[1] === "activity")
          return json(200, await store.heartbeatRunSession(principal.userId, input.sessionId));
        return json(200, await store.stopRunSession(principal.userId, input.sessionId));
      }
      const scheduleRoute =
        /^\/v1\/cloud\/schedules(?:\/([a-zA-Z0-9_-]+)(?:\/(run|runs))?)?$/u.exec(url.pathname);
      if (scheduleRoute) {
        const schedules = options.schedules;
        if (!schedules) return json(503, { error: "cloud_not_configured" });
        const scheduleId = scheduleRoute[1];
        const action = scheduleRoute[2];
        if (scheduleId === undefined && request.method === "GET")
          return json(200, await schedules.list(principal.userId));
        if (scheduleId === undefined && request.method === "POST") {
          if (!config.allowedUserIds.includes(principal.userId))
            return json(403, { error: "cloud_access_denied" });
          return json(
            200,
            await schedules.save(principal.userId, parse(decodeSchedule, await readJson(request))),
          );
        }
        if (scheduleId !== undefined && action === undefined && request.method === "DELETE") {
          if (!config.allowedUserIds.includes(principal.userId))
            return json(403, { error: "cloud_access_denied" });
          return json(200, { deleted: await schedules.remove(principal.userId, scheduleId) });
        }
        if (scheduleId !== undefined && action === "runs" && request.method === "GET")
          return json(200, await store.listBySchedule(principal.userId, scheduleId));
        if (scheduleId !== undefined && action === "run" && request.method === "POST") {
          if (!config.allowedUserIds.includes(principal.userId))
            return json(403, { error: "cloud_access_denied" });
          if (!options.runSchedule) return json(503, { error: "cloud_not_configured" });
          return json(200, await options.runSchedule(principal.userId, scheduleId));
        }
        return json(404, { error: "not_found" });
      }
      if (baseRoute && request.method === "GET")
        return json(200, await store.list(principal.userId));
      if (baseRoute && request.method === "POST") {
        if (!config.allowedUserIds.includes(principal.userId))
          return json(403, { error: "cloud_access_denied" });
        const input = parse(decodeCreate, await readJson(request));
        // Jobs always persist a pinned commit; branch and tag names are
        // resolved once at creation so a worker never tracks a moving ref.
        let sourceRevision = input.sourceRevision.toLowerCase();
        if (!PINNED_REVISION.test(sourceRevision)) {
          if (!options.revisions) throw new CloudJobError("source_revision_unavailable");
          sourceRevision = await options.revisions.resolve(
            input.repositoryUrl,
            input.sourceRevision,
          );
          if (!PINNED_REVISION.test(sourceRevision))
            throw new CloudJobError("source_revision_unavailable");
        }
        const result = await store.create(principal.userId, { ...input, sourceRevision });
        return json(result.created ? 201 : 200, result);
      }
      const route = /^\/v1\/cloud\/jobs\/([a-zA-Z0-9_-]+)(?:\/(events|cancel|responses))?$/u.exec(
        url.pathname,
      );
      if (!route) return json(404, { error: "not_found" });
      const jobId = route[1]!;
      if (!route[2] && request.method === "GET")
        return json(200, await store.get(principal.userId, jobId));
      if (route[2] === "events" && request.method === "GET") {
        return json(
          200,
          await store.events(
            principal.userId,
            jobId,
            cursor(url.searchParams.get("after"), 0, 0, 2_147_483_647),
            cursor(url.searchParams.get("limit"), 200, 1, 500),
          ),
        );
      }
      if (route[2] === "cancel" && request.method === "POST")
        return json(200, await store.cancel(principal.userId, jobId));
      if (route[2] === "responses" && request.method === "POST") {
        if (!config.allowedUserIds.includes(principal.userId))
          return json(403, { error: "cloud_access_denied" });
        return json(
          200,
          await store.respond(
            principal.userId,
            jobId,
            parse(decodeResponse, await readJson(request)),
          ),
        );
      }
      return json(404, { error: "not_found" });
    } catch (error) {
      if (error instanceof AccountAuthenticationError || error instanceof AccountSessionAccessError)
        return json(401, { error: "unauthorized" });
      if (error instanceof CloudJobError) {
        const status = ["not_found", "run_session_not_found"].includes(error.code)
          ? 404
          : ["insufficient_credits", "credit_account_missing", "run_hours_exhausted"].includes(
                error.code,
              )
            ? 402
            : ["cloud_not_entitled", "run_machine_not_entitled"].includes(error.code)
              ? 403
              : error.code === "storage_not_entitled"
                ? 403
                : ["storage_quota_exceeded", "artifact_too_large"].includes(error.code)
                  ? 413
                  : ["cloud_storage_not_configured", "storage_unavailable"].includes(error.code)
                    ? 503
                    : ["capacity_exceeded", "event_limit_exceeded"].includes(error.code)
                      ? 429
                      : ["environment_unavailable", "model_unavailable"].includes(error.code)
                        ? 422
                        : error.code.startsWith("invalid_")
                          ? 400
                          : 409;
        return json(status, { error: error.code });
      }
      // Neither worker capabilities, submitted prompts, nor DB error details are logged.
      console.error("Cloud control plane request failed", {
        method: request.method,
        path: url.pathname,
      });
      return json(500, { error: "internal_error" });
    }
  };
}

function parse<A>(decode: (value: unknown) => A, value: unknown): A {
  try {
    return decode(value);
  } catch {
    throw new CloudJobError("invalid_request");
  }
}
async function readJson(request: Request): Promise<Record<string, unknown>> {
  const body = await request.text();
  if (new TextEncoder().encode(body).byteLength > 64 * 1024)
    throw new CloudJobError("invalid_request");
  try {
    const parsed: unknown = JSON.parse(body);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error();
    return parsed as Record<string, unknown>;
  } catch {
    throw new CloudJobError("invalid_request");
  }
}
function parseGrant(body: Record<string, unknown>): {
  userId: string;
  entryId: string;
  amount: number;
  note?: string;
} {
  const { userId, entryId, amount, note } = body;
  if (typeof userId !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/u.test(userId))
    throw new CloudJobError("invalid_user_id");
  if (typeof entryId !== "string") throw new CloudJobError("invalid_entry_id");
  if (typeof amount !== "number") throw new CloudJobError("invalid_amount");
  if (note !== undefined && (typeof note !== "string" || note.length > 512))
    throw new CloudJobError("invalid_note");
  return note === undefined ? { userId, entryId, amount } : { userId, entryId, amount, note };
}

function artifactHeaders(request: Request): {
  kind: CloudArtifactKind;
  name: string;
  sha256: string;
  sizeBytes: number;
} {
  const kind = request.headers.get("x-axle-artifact-kind") as CloudArtifactKind | null;
  const name = request.headers.get("x-axle-artifact-name") ?? "";
  const sha256 = request.headers.get("x-axle-artifact-sha256") ?? "";
  const declaredLength = request.headers.get("x-axle-artifact-size-bytes");
  if (kind !== "diff" && kind !== "git-bundle" && kind !== "log")
    throw new CloudJobError("invalid_artifact");
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(name) || !/^[a-f0-9]{64}$/u.test(sha256))
    throw new CloudJobError("invalid_artifact");
  if (declaredLength === null || !/^\d+$/u.test(declaredLength))
    throw new CloudJobError("invalid_artifact");
  const sizeBytes = Number(declaredLength);
  if (!Number.isSafeInteger(sizeBytes) || sizeBytes > CLOUD_ARTIFACT_MAX_BYTES)
    throw new CloudJobError("artifact_too_large");
  return { kind, name, sha256, sizeBytes };
}

function verifyArtifactStream(
  body: ReadableStream<Uint8Array>,
  expectedBytes: number,
): {
  readonly body: ReadableStream<Uint8Array>;
  readonly error: () => CloudJobError | null;
  readonly sha256: () => string;
} {
  const hash = NodeCrypto.createHash("sha256");
  let total = 0;
  let digest: string | null = null;
  let failure: CloudJobError | null = null;
  const verifiedBody = body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(value, controller) {
        total += value.byteLength;
        if (total > CLOUD_ARTIFACT_MAX_BYTES) {
          failure = new CloudJobError("artifact_too_large");
          controller.error(failure);
          return;
        }
        if (total > expectedBytes) {
          failure = new CloudJobError("invalid_artifact");
          controller.error(failure);
          return;
        }
        hash.update(value);
        controller.enqueue(value);
      },
      flush(controller) {
        if (total !== expectedBytes) {
          failure = new CloudJobError("invalid_artifact");
          controller.error(failure);
          return;
        }
        digest = hash.digest("hex");
      },
    }),
  );
  return {
    body: verifiedBody,
    error: () => failure,
    sha256: () => {
      if (digest === null) throw new CloudJobError("invalid_artifact");
      return digest;
    },
  };
}

function cursor(value: string | null, fallback: number, minimum: number, maximum: number): number {
  if (value === null) return fallback;
  if (!/^\d+$/u.test(value)) throw new CloudJobError("invalid_cursor");
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < minimum || number > maximum)
    throw new CloudJobError("invalid_cursor");
  return number;
}
