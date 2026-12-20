// @effect-diagnostics nodeBuiltinImport:off globalConsole:off globalDate:off
import { sendEmailBestEffort, type EmailMessage, type EmailService } from "./email.ts";
import { matchesInternalToken } from "./internalAuth.ts";

const USER_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/u;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/u;
const AUTH_TEMPLATES = new Set([
  "welcome",
  "new_signin",
  "integration_disconnected",
  "account_deleted",
] as const);
type AuthEmailTemplate = "welcome" | "new_signin" | "integration_disconnected" | "account_deleted";

/**
 * Internal account emails triggered by the auth worker (welcome, new sign-in,
 * integration disconnect, and future account deletion). Resend credentials
 * stay only on this service; callers authenticate with the shared internal
 * token and never receive delivery details.
 */
export function createEmailRequestHandler(options: {
  email: EmailService | null;
  internalToken: string | null;
}) {
  const json = (status: number, payload: unknown) =>
    new Response(JSON.stringify(payload), {
      status,
      headers: {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
      },
    });
  return async (request: Request): Promise<Response | null> => {
    const url = new URL(request.url);
    if (!url.pathname.startsWith("/v1/internal/email/")) return null;
    if (request.method !== "POST" || url.pathname !== "/v1/internal/email/notify") {
      return json(404, { error: "not_found" });
    }
    const { email, internalToken } = options;
    if (!internalToken) return json(503, { error: "internal_not_configured" });
    if (!(await matchesInternalToken(request, internalToken))) {
      return json(401, { error: "invalid_internal_token" });
    }
    if (!email) return json(503, { error: "email_not_configured" });

    let parsed: Parameters<EmailService["send"]>[0] = null as never;
    try {
      const body = await readJson(request);
      parsed = parseNotification(body);
    } catch {
      return json(400, { error: "invalid_request" });
    }
    const sent = await sendEmailBestEffort(email, parsed);
    return json(200, { ok: true, sent });
  };
}

async function readJson(request: Request): Promise<Record<string, unknown>> {
  const body = await request.text();
  if (new TextEncoder().encode(body).byteLength > 16 * 1024) throw new Error("too_large");
  const parsed: unknown = JSON.parse(body);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("shape");
  return parsed as Record<string, unknown>;
}

function parseNotification(body: Record<string, unknown>): Parameters<EmailService["send"]>[0] {
  const { userId, template, data, dedupeKey, email } = body;
  if (typeof userId !== "string" || !USER_ID.test(userId)) throw new Error("user_id");
  if (typeof template !== "string" || !AUTH_TEMPLATES.has(template as AuthEmailTemplate)) {
    throw new Error("template");
  }
  if (data !== undefined && (data === null || typeof data !== "object" || Array.isArray(data))) {
    throw new Error("data");
  }
  const fields = (data ?? {}) as Record<string, unknown>;
  const message = parseMessage(template as AuthEmailTemplate, fields);
  return {
    userId,
    ...(email === undefined ? {} : { email: parseOptionalEmail(email) }),
    ...(dedupeKey === undefined ? {} : { dedupeKey: parseDedupeKey(dedupeKey) }),
    message,
  };
}

function parseMessage(template: AuthEmailTemplate, fields: Record<string, unknown>): EmailMessage {
  switch (template) {
    case "welcome": {
      const displayName = optionalText(fields.displayName, 120);
      return { template, data: { displayName } };
    }
    case "new_signin": {
      const providerName = requiredText(fields.providerName, 80);
      const occurredAt = optionalTimestamp(fields.occurredAt);
      return { template, data: { providerName, occurredAt } };
    }
    case "integration_disconnected": {
      const integrationName = requiredText(fields.integrationName, 80);
      const disconnectedAt = optionalTimestamp(fields.disconnectedAt);
      return { template, data: { integrationName, disconnectedAt } };
    }
    case "account_deleted": {
      const deletedAt = optionalTimestamp(fields.deletedAt);
      return { template, data: { deletedAt } };
    }
  }
}

function parseOptionalEmail(value: unknown): string | null {
  if (value === null) return null;
  if (typeof value !== "string") throw new Error("email");
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > 254 || !EMAIL.test(trimmed)) {
    throw new Error("email");
  }
  return trimmed;
}

function parseDedupeKey(value: unknown): string {
  if (typeof value !== "string") throw new Error("dedupe");
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > 200 || /[\u0000-\u001f\u007f]/u.test(trimmed)) {
    throw new Error("dedupe");
  }
  return trimmed;
}

function requiredText(value: unknown, maxLength: number): string {
  if (typeof value !== "string") throw new Error("text");
  const trimmed = value.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > maxLength ||
    /[\u0000-\u001f\u007f]/u.test(trimmed)
  ) {
    throw new Error("text");
  }
  return trimmed;
}

function optionalText(value: unknown, maxLength: number): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") throw new Error("text");
  const trimmed = value.trim();
  if (trimmed.length === 0) return null;
  if (trimmed.length > maxLength) throw new Error("text");
  return trimmed;
}

function optionalTimestamp(value: unknown): string {
  if (value === undefined || value === null || value === "") return new Date().toISOString();
  if (typeof value !== "string") throw new Error("timestamp");
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) throw new Error("timestamp");
  return date.toISOString();
}
