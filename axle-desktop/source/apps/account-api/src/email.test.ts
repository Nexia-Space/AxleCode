// @effect-diagnostics globalDate:off
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  createEmailService,
  createResendSender,
  readEmailConfig,
  renderEmailMessage,
  sendPlanPassEmails,
  type EmailConfig,
  type EmailDatabase,
  type EmailSender,
} from "./email.ts";
import { createEmailRequestHandler } from "./emailHandler.ts";

const configFixture: EmailConfig = {
  apiKey: "re_test_123",
  from: "Axle <notifications@heyaxle.click>",
  replyTo: "support@heyaxle.click",
  supportEmail: "support@heyaxle.click",
  appUrl: "https://www.heyaxle.click",
  apiUrl: "https://api.resend.com",
  logoUrl: "https://axle-landing.axle-workers.workers.dev/axle-logo.png",
};

function fakeDatabase() {
  const emails = new Map<string, string>();
  const deliveries = new Map<
    string,
    { status: "sending" | "sent" | "failed"; providerMessageId: string | null }
  >();
  const db: EmailDatabase = {
    async rememberAccountEmail(userId, email, _source) {
      emails.set(userId, email);
    },
    async accountEmail(userId) {
      return emails.get(userId) ?? null;
    },
    async claimEmailDelivery(dedupeKey) {
      if (deliveries.has(dedupeKey)) return false;
      deliveries.set(dedupeKey, { status: "sending", providerMessageId: null });
      return true;
    },
    async completeEmailDelivery(dedupeKey, input) {
      const existing = deliveries.get(dedupeKey);
      if (existing) {
        existing.status = input.status;
        existing.providerMessageId = input.providerMessageId;
      }
    },
  };
  return { db, emails, deliveries };
}

function serviceWith(options?: { config?: EmailConfig | null; sender?: EmailSender }) {
  const db = fakeDatabase();
  const sender: EmailSender =
    options?.sender ??
    ({
      send: vi.fn(async () => ({ id: "msg_123" })),
    } as unknown as EmailSender);
  const service = createEmailService({
    config: options?.config === undefined ? configFixture : options.config,
    database: db.db,
    sender,
  });
  return { db, sender, service };
}

describe("email configuration and rendering", () => {
  it("disables delivery until RESEND_API_KEY is present", () => {
    expect(readEmailConfig({})).toBeNull();
    expect(readEmailConfig({ RESEND_API_KEY: "  " })).toBeNull();
    const config = readEmailConfig({
      RESEND_API_KEY: "re_test",
      AXLE_EMAIL_FROM: "Axle <no-reply@example.com>",
      AXLE_EMAIL_REPLY_TO: "support@example.com",
      AXLE_EMAIL_APP_URL: "https://www.example.com/",
      AXLE_EMAIL_LOGO_URL: "https://www.example.com/assets/axle-logo.png",
    });
    expect(config?.from).toBe("Axle <no-reply@example.com>");
    expect(config?.supportEmail).toBe("support@example.com");
    expect(config?.appUrl).toBe("https://www.example.com");
    expect(config?.logoUrl).toBe("https://www.example.com/assets/axle-logo.png");
  });

  it("renders a welcome message with escaped user input", () => {
    const rendered = renderEmailMessage(configFixture, {
      template: "welcome",
      data: { displayName: "<Ada> & friends" },
    });
    expect(rendered.subject).toBe("Welcome to Axle");
    expect(rendered.html).toContain("&lt;Ada&gt; &amp; friends");
    expect(rendered.html).toContain(
      'src="https://axle-landing.axle-workers.workers.dev/axle-logo.png"',
    );
    expect(rendered.html).toContain("support@heyaxle.click");
    expect(rendered.html).not.toContain("data:image/svg+xml");
    expect(rendered.text).toContain("Hi <Ada> & friends,");
  });
});

describe("resend sender", () => {
  it("posts to /emails with the idempotency key", async () => {
    const fetcher = vi.fn(
      async () => new Response(JSON.stringify({ id: "msg_abc" }), { status: 200 }),
    );
    const sender = createResendSender(configFixture, fetcher as never);
    const result = await sender.send({
      to: "user@example.com",
      subject: "Hi",
      html: "<p>Hi</p>",
      text: "Hi",
      idempotencyKey: "dedupe-1",
    });
    expect(result?.id).toBe("msg_abc");
    expect(fetcher).toHaveBeenCalledWith(
      "https://api.resend.com/emails",
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({ "idempotency-key": "dedupe-1" }),
        body: expect.stringContaining('"to":["user@example.com"]'),
      }),
    );
  });
});

describe("email service", () => {
  afterEach(() => vi.restoreAllMocks());

  it("remembers the supplied address and sends idempotently", async () => {
    const { db, sender, service } = serviceWith();
    const result = await service.send({
      userId: "user-a",
      email: "User@Example.com",
      dedupeKey: "welcome-1",
      message: { template: "welcome", data: { displayName: "Ada" } },
    });
    expect(result).toBe(true);
    expect(db.emails.get("user-a")).toBe("user@example.com");
    expect(sender.send).toHaveBeenCalledWith(
      expect.objectContaining({ to: "user@example.com", idempotencyKey: "welcome-1" }),
    );
  });

  it("does not send twice for the same dedupe key", async () => {
    const { sender, service } = serviceWith();
    const input = {
      userId: "user-a",
      email: "a@example.com",
      dedupeKey: "same",
      message: { template: "welcome", data: { displayName: null } },
    } as const;
    await service.send(input);
    await service.send(input);
    expect(sender.send).toHaveBeenCalledTimes(1);
  });

  it("returns false when email delivery is not configured", async () => {
    const { service } = serviceWith({ config: null });
    expect(
      await service.send({
        userId: "user-a",
        email: "a@example.com",
        message: { template: "welcome", data: { displayName: null } },
      }),
    ).toBe(false);
  });
});

describe("plan-pass notifier", () => {
  it("sends ending and expired notices with stable dedupe keys", async () => {
    const { sender, service } = serviceWith();
    const store = {
      planPassDue: vi.fn(async () => ({
        subscriptions: [
          {
            userId: "ending-user",
            planId: "pro",
            expiresAt: "2026-02-01T00:00:00.000Z",
          },
          {
            userId: "expired-user",
            planId: "ultra",
            expiresAt: "2026-01-14T00:00:00.000Z",
          },
        ],
      })),
    };
    await service.rememberEmail("ending-user", "ending@example.com");
    await service.rememberEmail("expired-user", "expired@example.com");
    const result = await sendPlanPassEmails(service, store, new Date("2026-01-30T00:00:00Z"));
    expect(result.sent).toBe(2);
    expect(sender.send).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        idempotencyKey: "plan_pass_ending:ending-user:2026-02-01T00:00:00.000Z",
      }),
    );
    expect(sender.send).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        idempotencyKey: "plan_pass_expired:expired-user:2026-01-14T00:00:00.000Z",
      }),
    );
  });

  it("returns zeroes when the notifier is disabled", async () => {
    expect(await sendPlanPassEmails(null, null)).toEqual({ checked: 0, sent: 0 });
  });
});

describe("internal email notify route", () => {
  it("returns 503 before the internal token is configured", async () => {
    const handler = createEmailRequestHandler({ email: null, internalToken: null });
    const response = await handler?.(
      new Request("https://account.invalid/v1/internal/email/notify", { method: "POST" }),
    );
    expect(response?.status).toBe(503);
  });

  it("rejects an invalid payload shape", async () => {
    const { service } = serviceWith();
    const handler = createEmailRequestHandler({ email: service, internalToken: "tok" });
    const response = await handler?.(
      new Request("https://account.invalid/v1/internal/email/notify", {
        method: "POST",
        headers: { authorization: "Bearer tok", "content-type": "application/json" },
        body: JSON.stringify({ userId: "user-a", email: "a@example.com", template: "welcome" }),
      }),
    );
    expect(response?.status).toBe(200);
    expect(await response?.json()).toMatchObject({ ok: true, sent: true });
  });

  it("returns 401 for the wrong internal token", async () => {
    const { service } = serviceWith();
    const handler = createEmailRequestHandler({ email: service, internalToken: "expected" });
    const response = await handler?.(
      new Request("https://account.invalid/v1/internal/email/notify", {
        method: "POST",
        headers: { authorization: "Bearer wrong", "content-type": "application/json" },
        body: JSON.stringify({ userId: "user-a", email: "a@example.com", template: "welcome" }),
      }),
    );
    expect(response?.status).toBe(401);
  });
});
