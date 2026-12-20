// @effect-diagnostics nodeBuiltinImport:off globalFetch:off globalConsole:off globalDate:off
import * as NodeCrypto from "node:crypto";

/**
 * Resend transactional email client and templates.
 *
 * Configuration is optional: without `RESEND_API_KEY` the app still records
 * account emails and evaluates notification triggers, but delivery is a no-op.
 * That keeps local development and preview deployments from sending mail while
 * making production activation a single Worker secret.
 */
export interface EmailConfig {
  readonly apiKey: string;
  readonly from: string;
  readonly replyTo: string;
  readonly appUrl: string;
  readonly supportEmail: string;
  readonly apiUrl: string;
  readonly logoUrl: string;
}
export const DEFAULT_EMAIL_FROM = "Axle <notifications@heyaxle.click>";
export const DEFAULT_EMAIL_REPLY_TO = "support@heyaxle.click";
export const DEFAULT_EMAIL_APP_URL = "https://www.heyaxle.click";
export const DEFAULT_EMAIL_LOGO_URL = "https://axle-landing.axle-workers.workers.dev/axle-logo.png";
export const DEFAULT_RESEND_API_URL = "https://api.resend.com";

export function readEmailConfig(
  env: Readonly<Record<string, string | undefined>>,
): EmailConfig | null {
  const apiKey = env.RESEND_API_KEY?.trim();
  if (!apiKey) return null;
  const from = env.AXLE_EMAIL_FROM?.trim() || DEFAULT_EMAIL_FROM;
  const replyTo = env.AXLE_EMAIL_REPLY_TO?.trim() || DEFAULT_EMAIL_REPLY_TO;
  const supportEmail = extractPlainEmail(replyTo) ?? DEFAULT_EMAIL_REPLY_TO;
  const appUrl = normalizeBaseUrl(
    env.AXLE_EMAIL_APP_URL?.trim() || DEFAULT_EMAIL_APP_URL,
    "AXLE_EMAIL_APP_URL",
  );
  const apiUrl = normalizeBaseUrl(
    env.AXLE_EMAIL_API_URL?.trim() || DEFAULT_RESEND_API_URL,
    "AXLE_EMAIL_API_URL",
  );
  const logoUrl = normalizeBaseUrl(
    env.AXLE_EMAIL_LOGO_URL?.trim() || DEFAULT_EMAIL_LOGO_URL,
    "AXLE_EMAIL_LOGO_URL",
  );
  return { apiKey, from, replyTo, supportEmail, appUrl, apiUrl, logoUrl };
}

export interface OutgoingEmail {
  readonly to: string;
  readonly subject: string;
  readonly html: string;
  readonly text: string;
  readonly idempotencyKey?: string;
}

export interface EmailSender {
  /** Returns the provider message id, or null when delivery could not be accepted. */
  send(message: OutgoingEmail): Promise<{ id: string | null } | null>;
}

export type ResendFetch = (input: string, init?: RequestInit) => Promise<Response>;

export function createResendSender(
  config: EmailConfig,
  fetcher: ResendFetch = (input, init) => fetch(input, init),
): EmailSender {
  return {
    async send(message) {
      let response: Response;
      try {
        response = await fetcher(`${config.apiUrl}/emails`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${config.apiKey}`,
            "content-type": "application/json",
            ...(message.idempotencyKey ? { "idempotency-key": message.idempotencyKey } : {}),
          },
          body: JSON.stringify({
            from: config.from,
            to: [message.to],
            reply_to: config.replyTo,
            subject: message.subject,
            html: message.html,
            text: message.text,
          }),
          signal: AbortSignal.timeout(10_000),
        });
      } catch {
        // Never log transport errors from fetch: they may include message details.
        console.error("email_delivery_failed", { reason: "transport" });
        return null;
      }
      const payload = (await response.json().catch(() => null)) as { id?: unknown } | null;
      if (!response.ok) {
        // Resend error bodies can echo recipient addresses; keep logs free of PII.
        console.error("email_delivery_failed", { status: response.status });
        return null;
      }
      return { id: typeof payload?.id === "string" ? payload.id : null };
    },
  };
}

export interface EmailDatabase {
  rememberAccountEmail(userId: string, email: string, source?: string): Promise<void>;
  accountEmail(userId: string): Promise<string | null>;
  claimEmailDelivery(
    dedupeKey: string,
    input: { readonly userId: string; readonly template: string },
  ): Promise<boolean>;
  completeEmailDelivery(
    dedupeKey: string,
    input: { readonly status: "sent" | "failed"; readonly providerMessageId: string | null },
  ): Promise<void>;
}

export interface PurchaseReceiptData {
  readonly productName: string;
  readonly description: string;
  readonly rows: ReadonlyArray<{ readonly label: string; readonly value: string }>;
  readonly reference: string | null;
  readonly occurredAt: string;
}

export type CloudJobResultState = "completed" | "failed" | "cancelled" | "interrupted";

export type EmailMessage =
  | { readonly template: "welcome"; readonly data: { readonly displayName: string | null } }
  | { readonly template: "purchase_receipt"; readonly data: PurchaseReceiptData }
  | {
      readonly template: "plan_pass_ending";
      readonly data: {
        readonly planId: string;
        readonly planName: string;
        readonly expiresAt: string;
        readonly daysRemaining: number;
      };
    }
  | {
      readonly template: "plan_pass_expired";
      readonly data: {
        readonly planId: string;
        readonly planName: string;
        readonly expiredAt: string;
      };
    }
  | {
      readonly template: "cloud_job_result";
      readonly data: {
        readonly jobId: string;
        readonly state: CloudJobResultState;
        readonly repository: string;
        readonly failureReason: string | null;
        readonly finishedAt: string;
      };
    }
  | {
      readonly template: "schedule_failed";
      readonly data: {
        readonly scheduleTitle: string;
        readonly scheduleId: string;
        readonly reason: string;
        readonly occurredAt: string;
      };
    }
  | {
      readonly template: "usage_exhausted";
      readonly data: {
        readonly kind: "run_hours" | "credits";
        readonly detail: string;
        readonly actionHint: string;
        readonly occurredAt: string;
      };
    }
  | {
      readonly template: "integration_disconnected";
      readonly data: {
        readonly integrationName: string;
        readonly disconnectedAt: string;
      };
    }
  | {
      readonly template: "new_signin";
      readonly data: {
        readonly providerName: string;
        readonly occurredAt: string;
      };
    }
  | {
      readonly template: "account_deleted";
      readonly data: { readonly deletedAt: string };
    };

export interface EmailService {
  /** Persists a verified or checkout-supplied address for later account notices. */
  rememberEmail(userId: string, email: string | null | undefined, source?: string): Promise<void>;
  lookupEmail(userId: string): Promise<string | null>;
  /**
   * Sends a transactional message to the account's stored (or supplied) email.
   * `dedupeKey` makes retried triggers idempotent across requests and isolates.
   */
  send(input: {
    readonly userId: string;
    readonly email?: string | null;
    readonly dedupeKey?: string;
    readonly message: EmailMessage;
  }): Promise<boolean>;
  isEnabled(): boolean;
}

export function createEmailService(options: {
  readonly config: EmailConfig | null;
  readonly database: EmailDatabase;
  readonly sender?: EmailSender | null;
  readonly now?: () => Date;
}): EmailService {
  const { config, database } = options;
  const sender = options.sender ?? (config === null ? null : createResendSender(config));
  const now = options.now ?? (() => new Date());

  const rememberEmail = async (
    userId: string,
    email: string | null | undefined,
    source?: string,
  ): Promise<void> => {
    const normalized = normalizeEmail(email);
    if (!normalized) return;
    try {
      await database.rememberAccountEmail(userId, normalized, source);
    } catch {
      console.error("email_capture_failed", { reason: "database" });
    }
  };

  const lookupEmail = async (userId: string): Promise<string | null> => {
    try {
      return normalizeEmail(await database.accountEmail(userId));
    } catch {
      console.error("email_lookup_failed", { reason: "database" });
      return null;
    }
  };

  return {
    rememberEmail,
    lookupEmail,
    isEnabled: () => sender !== null,
    async send(input) {
      if (input.email !== undefined && input.email !== null) {
        await rememberEmail(input.userId, input.email, "event");
      }
      if (sender === null || config === null) return false;
      try {
        const to = normalizeEmail(input.email) ?? (await lookupEmail(input.userId));
        if (!to) return false;
        const rendered = renderEmailMessage(config, input.message);
        const dedupeKey =
          input.dedupeKey?.trim() || `email:${input.message.template}:${NodeCrypto.randomUUID()}`;
        if (dedupeKey.length > 240) {
          console.error("email_delivery_failed", { reason: "dedupe_key" });
          return false;
        }
        const claimed = await database.claimEmailDelivery(dedupeKey, {
          userId: input.userId,
          template: input.message.template,
        });
        if (!claimed) return false;
        const result = await sender.send({
          to,
          subject: rendered.subject,
          html: rendered.html,
          text: rendered.text,
          idempotencyKey: dedupeKey,
        });
        await database
          .completeEmailDelivery(dedupeKey, {
            status: result === null ? "failed" : "sent",
            providerMessageId: result?.id ?? null,
          })
          .catch(() => console.error("email_delivery_record_failed"));
        return result !== null;
      } catch {
        console.error("email_delivery_failed", { reason: "internal" });
        return false;
      }
    },
  };
}

/** Best-effort wrapper for trigger sites: email failures never fail the request. */
export async function sendEmailBestEffort(
  service: EmailService | null | undefined,
  input: Parameters<EmailService["send"]>[0],
): Promise<boolean> {
  if (!service) return false;
  try {
    return await service.send(input);
  } catch {
    console.error("email_delivery_failed", { reason: "trigger" });
    return false;
  }
}

const PLAN_PASS_ENDING_WINDOW_MS = 3 * 24 * 60 * 60 * 1000;
const PLAN_PASS_EXPIRED_LOOKBACK_MS = 2 * 24 * 60 * 60 * 1000;
const PLAN_PASS_EMAIL_BATCH = 100;
const DAY_MS = 24 * 60 * 60 * 1000;

export interface PlanPassSubscription {
  readonly userId: string;
  readonly planId: string;
  readonly expiresAt: string;
}

export interface PlanPassDueStore {
  planPassDue(input: {
    readonly endingUntil: Date;
    readonly expiredSince: Date;
    readonly limit: number;
  }): Promise<{ readonly subscriptions: ReadonlyArray<PlanPassSubscription> }>;
}

/**
 * Sends one plan-pass email per active subscription that is either expiring
 * within the notice window or expired within the lookback window. The email
 * service's delivery ledger keeps repeated cron runs from sending duplicates.
 */
export async function sendPlanPassEmails(
  email: EmailService | null | undefined,
  store: PlanPassDueStore | null | undefined,
  now: Date = new Date(),
): Promise<{ checked: number; sent: number }> {
  if (!email || !store) return { checked: 0, sent: 0 };
  const endingUntil = new Date(now.getTime() + PLAN_PASS_ENDING_WINDOW_MS);
  const expiredSince = new Date(now.getTime() - PLAN_PASS_EXPIRED_LOOKBACK_MS);
  try {
    const { subscriptions } = await store.planPassDue({
      endingUntil,
      expiredSince,
      limit: PLAN_PASS_EMAIL_BATCH,
    });
    let sent = 0;
    for (const subscription of subscriptions) {
      const expiresMs = Date.parse(subscription.expiresAt);
      if (!Number.isFinite(expiresMs)) continue;
      const expired = expiresMs <= now.getTime();
      const planName = formatPlanName(subscription.planId);
      const delivered = await sendEmailBestEffort(email, {
        userId: subscription.userId,
        dedupeKey: `${expired ? "plan_pass_expired" : "plan_pass_ending"}:${subscription.userId}:${subscription.expiresAt}`,
        message: expired
          ? {
              template: "plan_pass_expired",
              data: {
                planId: subscription.planId,
                planName,
                expiredAt: subscription.expiresAt,
              },
            }
          : {
              template: "plan_pass_ending",
              data: {
                planId: subscription.planId,
                planName,
                expiresAt: subscription.expiresAt,
                daysRemaining: Math.max(1, Math.ceil((expiresMs - now.getTime()) / DAY_MS)),
              },
            },
      });
      if (delivered) sent += 1;
    }
    return { checked: subscriptions.length, sent };
  } catch {
    console.error("email_plan_pass_failed", { reason: "query" });
    return { checked: 0, sent: 0 };
  }
}

export function formatPlanName(planId: string): string {
  const labels: Readonly<Record<string, string>> = {
    free: "Free",
    pro: "Pro",
    "pro-plus": "Pro+",
    ultra: "Ultra",
    credits: "Credits",
    "run-hours": "Run hours",
  };
  return (
    labels[planId] ??
    planId
      .split(/[-_]/u)
      .filter(Boolean)
      .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
      .join(" ")
  );
}

export function humanizeErrorCode(code: string): string {
  const labels: Readonly<Record<string, string>> = {
    capacity_exceeded: "Concurrent job limit reached",
    cloud_not_entitled: "Cloud access is not included in the current plan",
    deadline_exceeded: "Deadline exceeded",
    dispatch_failed: "Dispatch failed",
    environment_unavailable: "Environment unavailable",
    insufficient_credits: "Insufficient credits",
    lease_expired: "Lease expired",
    model_unavailable: "Model unavailable",
    run_hours_exhausted: "Run hours exhausted",
    schedule_limit_reached: "Schedule limit reached",
    source_revision_unavailable: "Source revision unavailable",
  };
  return (
    labels[code] ?? code.replace(/[_-]+/gu, " ").replace(/\b\w/gu, (letter) => letter.toUpperCase())
  );
}

export function renderEmailMessage(
  config: EmailConfig,
  message: EmailMessage,
): { readonly subject: string; readonly html: string; readonly text: string } {
  const content = messageContent(config, message);
  const html = renderHtml(config, content);
  const text = renderText(config, content);
  return { subject: content.subject, html, text };
}

interface EmailContent {
  readonly subject: string;
  readonly preheader: string;
  readonly eyebrow: string;
  readonly title: string;
  readonly paragraphs: ReadonlyArray<string>;
  readonly rows: ReadonlyArray<{ readonly label: string; readonly value: string }>;
  readonly ctaLabel: string;
  readonly ctaUrl: string;
}

function messageContent(config: EmailConfig, message: EmailMessage): EmailContent {
  switch (message.template) {
    case "welcome": {
      const name = cleanInline(message.data.displayName ?? "", 80);
      const greeting = name ? `Hi ${name},` : "Hello,";
      return {
        subject: "Welcome to Axle",
        preheader: "Your Axle account is ready.",
        eyebrow: "Welcome",
        title: "Welcome to Axle",
        paragraphs: [
          greeting,
          "Your Axle account is ready. Sign in on the desktop app to bring your files, terminal, and model providers into one focused workspace.",
        ],
        rows: [],
        ctaLabel: "Open Axle",
        ctaUrl: config.appUrl,
      };
    }
    case "purchase_receipt": {
      const { data } = message;
      const rows = [
        ...data.rows,
        ...(data.reference ? [{ label: "Reference", value: data.reference }] : []),
        { label: "Date", value: formatUtcTimestamp(data.occurredAt) },
      ];
      return {
        subject: `Receipt — ${cleanInline(data.productName, 100)}`,
        preheader: `Your ${cleanInline(data.productName, 100)} purchase is confirmed.`,
        eyebrow: "Receipt",
        title: "Payment received",
        paragraphs: [
          `Thanks for your purchase. ${cleanInline(data.description, 160)} has been applied to your Axle account.`,
        ],
        rows,
        ctaLabel: "Open Axle",
        ctaUrl: config.appUrl,
      };
    }
    case "plan_pass_ending": {
      const { data } = message;
      const dayLabel = data.daysRemaining === 1 ? "1 day" : `${data.daysRemaining} days`;
      return {
        subject: `Your ${data.planName} pass ends soon`,
        preheader: `Your ${data.planName} pass ends on ${formatUtcTimestamp(data.expiresAt)}.`,
        eyebrow: "Plan update",
        title: `Your ${data.planName} pass ends in ${dayLabel}`,
        paragraphs: [
          `Your prepaid ${data.planName} pass ends on ${formatUtcTimestamp(data.expiresAt)}. Renew to keep paid cloud features and included run hours.`,
        ],
        rows: [
          { label: "Plan", value: data.planName },
          { label: "Expires", value: formatUtcTimestamp(data.expiresAt) },
          { label: "Time remaining", value: dayLabel },
        ],
        ctaLabel: `Renew ${data.planName}`,
        ctaUrl: `${config.appUrl}/pricing`,
      };
    }
    case "plan_pass_expired": {
      const { data } = message;
      return {
        subject: `Your ${data.planName} pass has ended`,
        preheader: `Your ${data.planName} pass expired on ${formatUtcTimestamp(data.expiredAt)}.`,
        eyebrow: "Plan update",
        title: `Your ${data.planName} pass has ended`,
        paragraphs: [
          `Your prepaid ${data.planName} pass expired on ${formatUtcTimestamp(data.expiredAt)}. Your account is back on the Free plan.`,
          "You can renew any time to restore paid cloud features and included run hours.",
        ],
        rows: [
          { label: "Plan", value: data.planName },
          { label: "Ended", value: formatUtcTimestamp(data.expiredAt) },
        ],
        ctaLabel: `Renew ${data.planName}`,
        ctaUrl: `${config.appUrl}/pricing`,
      };
    }
    case "cloud_job_result": {
      const { data } = message;
      const title = cloudJobTitle(data.state);
      const paragraphs =
        data.state === "completed"
          ? [`Cloud job ${data.jobId} finished successfully.`, "Open Axle to review the result."]
          : data.state === "failed"
            ? [
                `Cloud job ${data.jobId} did not complete.`,
                "Open Axle to review the job events and try again.",
              ]
            : data.state === "cancelled"
              ? [
                  `Cloud job ${data.jobId} was cancelled.`,
                  "Open Axle to start a new run when you are ready.",
                ]
              : [
                  `Cloud job ${data.jobId} was interrupted before it finished.`,
                  "Open Axle to review the job and start a new run.",
                ];
      return {
        subject: title,
        preheader: `${title} for ${data.repository}.`,
        eyebrow: "Cloud job",
        title,
        paragraphs,
        rows: [
          { label: "Job", value: data.jobId },
          { label: "Repository", value: data.repository },
          { label: "Status", value: cloudJobStatusLabel(data.state) },
          ...(data.failureReason ? [{ label: "Reason", value: data.failureReason }] : []),
          { label: "Finished", value: formatUtcTimestamp(data.finishedAt) },
        ],
        ctaLabel: "Open Axle",
        ctaUrl: config.appUrl,
      };
    }
    case "schedule_failed": {
      const { data } = message;
      return {
        subject: `Scheduled task failed: ${cleanInline(data.scheduleTitle, 100)}`,
        preheader: `${cleanInline(data.scheduleTitle, 100)} did not start on its latest run.`,
        eyebrow: "Scheduled task",
        title: "Scheduled task failed",
        paragraphs: [
          `"${cleanInline(data.scheduleTitle, 100)}" did not start on its latest run.`,
          "Open Axle to check the schedule and its recent runs.",
        ],
        rows: [
          { label: "Task", value: cleanInline(data.scheduleTitle, 100) },
          { label: "Schedule", value: data.scheduleId },
          { label: "Reason", value: data.reason },
          { label: "Time", value: formatUtcTimestamp(data.occurredAt) },
        ],
        ctaLabel: "Open Axle",
        ctaUrl: config.appUrl,
      };
    }
    case "usage_exhausted": {
      const { data } = message;
      const isRunHours = data.kind === "run_hours";
      return {
        subject: isRunHours
          ? "Your Axle run hours are exhausted"
          : "Your Axle credits are exhausted",
        preheader: isRunHours
          ? "Your available run hours are used up."
          : "Your credit balance needs a top-up.",
        eyebrow: "Usage limit",
        title: isRunHours ? "Run hours exhausted" : "Credits exhausted",
        paragraphs: [data.detail, data.actionHint],
        rows: [
          { label: "Limit", value: isRunHours ? "Run hours" : "Credits" },
          { label: "Status", value: "Exhausted" },
          { label: "Time", value: formatUtcTimestamp(data.occurredAt) },
        ],
        ctaLabel: "View plans & top-ups",
        ctaUrl: `${config.appUrl}/pricing`,
      };
    }
    case "integration_disconnected": {
      const { data } = message;
      const integration = cleanInline(data.integrationName, 60);
      return {
        subject: `${integration} was disconnected from Axle`,
        preheader: `The ${integration} integration is no longer connected.`,
        eyebrow: "Integration",
        title: `${integration} disconnected`,
        paragraphs: [
          `The ${integration} integration was disconnected from your Axle account. Tools that use it will stop working until you reconnect.`,
        ],
        rows: [
          { label: "Integration", value: integration },
          { label: "Status", value: "Disconnected" },
          { label: "Time", value: formatUtcTimestamp(data.disconnectedAt) },
        ],
        ctaLabel: "Open Axle",
        ctaUrl: config.appUrl,
      };
    }
    case "new_signin": {
      const { data } = message;
      const provider = cleanInline(data.providerName, 60);
      return {
        subject: "New sign-in to your Axle account",
        preheader: `A new sign-in completed with ${provider}.`,
        eyebrow: "Account security",
        title: "New sign-in to Axle",
        paragraphs: [
          `A new sign-in to your Axle account was completed with ${provider}.`,
          `If this was you, no action is needed. If this wasn't you, contact ${config.supportEmail} immediately.`,
        ],
        rows: [
          { label: "Method", value: provider },
          { label: "Time", value: formatUtcTimestamp(data.occurredAt) },
        ],
        ctaLabel: "Open Axle",
        ctaUrl: config.appUrl,
      };
    }
    case "account_deleted": {
      const { data } = message;
      return {
        subject: "Your Axle account has been deleted",
        preheader: "Your Axle account and associated account data have been deleted.",
        eyebrow: "Account",
        title: "Your Axle account has been deleted",
        paragraphs: [
          "Your Axle account and associated account data have been deleted.",
          `If you did not expect this, contact ${config.supportEmail} immediately.`,
        ],
        rows: [{ label: "Deleted", value: formatUtcTimestamp(data.deletedAt) }],
        ctaLabel: "Contact support",
        ctaUrl: `mailto:${config.supportEmail}`,
      };
    }
  }
}

function renderHtml(config: EmailConfig, content: EmailContent): string {
  const title = escapeHtml(content.title);
  const subject = escapeHtml(content.subject);
  const preheader = escapeHtml(content.preheader);
  const paragraphs = content.paragraphs
    .map(
      (paragraph) =>
        `<p style="margin:12px 0 0;font-size:15px;line-height:1.7;color:#5c5c58;">${escapeHtml(paragraph)}</p>`,
    )
    .join("");
  const rows =
    content.rows.length === 0
      ? ""
      : `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin-top:24px;background:#f8f8f5;border:1px solid #ecece7;border-radius:12px;border-collapse:separate;">${content.rows
          .map(
            (row, index) =>
              `<tr><td style="padding:${index === 0 ? "14px" : "10px"} 16px ${index === content.rows.length - 1 ? "14px" : "10px"};font-size:13px;line-height:1.5;color:#7c7c76;border-top:${index === 0 ? "0" : "1px solid #ecece7"};">${escapeHtml(row.label)}</td><td align="right" style="padding:${index === 0 ? "14px" : "10px"} 16px ${index === content.rows.length - 1 ? "14px" : "10px"};font-size:13px;line-height:1.5;color:#101010;font-weight:600;border-top:${index === 0 ? "0" : "1px solid #ecece7"};word-break:break-word;">${escapeHtml(row.value)}</td></tr>`,
          )
          .join("")}</table>`;
  const appHost = escapeHtml(displayHost(config.appUrl));
  const support = escapeHtml(config.supportEmail);
  const logoUrl = escapeHtml(config.logoUrl);
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light">
<title>${subject}</title>
</head>
<body style="margin:0;padding:0;background:#f4f4f2;color:#101010;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif;">
<div style="display:none;max-height:0;overflow:hidden;opacity:0;color:#f4f4f2;font-size:1px;line-height:1px;">${preheader}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="width:100%;background:#f4f4f2;">
<tr><td align="center" style="padding:36px 16px;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="width:100%;max-width:600px;background:#ffffff;border:1px solid #e7e7e2;border-radius:16px;border-collapse:separate;box-shadow:0 12px 32px rgba(0,0,0,0.06);">
<tr><td style="border-top:6px solid #080808;border-radius:16px 16px 0 0;padding:28px 38px 0 38px;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
<tr>
<td valign="middle">
<img src="${logoUrl}" alt="Axle" width="36" height="35" style="display:block;width:36px;height:35px;border:0;outline:none;text-decoration:none;" />
</td>
<td valign="middle" style="padding-left:13px;font-size:12px;line-height:1;letter-spacing:0.24em;font-weight:700;color:#080808;">AXLE</td>
</tr>
</table>
</td></tr>
<tr><td style="padding:28px 38px 0 38px;">
<div style="display:inline-block;padding:6px 10px;background:#f1f1ec;border-radius:999px;font-size:11px;line-height:1.2;letter-spacing:0.12em;text-transform:uppercase;color:#080808;font-weight:600;">${escapeHtml(content.eyebrow)}</div>
<h1 style="margin:14px 0 0;font-size:26px;line-height:1.25;letter-spacing:-0.025em;font-weight:700;color:#080808;">${title}</h1>
${paragraphs}
${rows}
<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin-top:28px;">
<tr><td style="border-radius:10px;background:#080808;">
<a href="${escapeHtml(content.ctaUrl)}" style="display:inline-block;padding:13px 22px;font-size:14px;line-height:1.2;font-weight:600;color:#f5f5f5;text-decoration:none;border-radius:10px;">${escapeHtml(content.ctaLabel)}</a>
</td></tr>
</table>
</td></tr>
<tr><td style="padding:32px 38px 30px 38px;">
<div style="border-top:1px solid #ecece7;padding-top:20px;font-size:12px;line-height:1.7;color:#7c7c76;">
You're receiving this transactional message because of activity on your <strong style="color:#080808;">Axle</strong> account.<br>
Need help? Reply to this email or contact <a href="mailto:${support}" style="color:#080808;text-decoration:underline;">${support}</a>.<br>
<a href="${escapeHtml(config.appUrl)}" style="color:#080808;text-decoration:underline;">${appHost}</a>
</div>
</td></tr>
</table>
</td></tr>
</table>
</body>
</html>`;
}

function renderText(config: EmailConfig, content: EmailContent): string {
  const lines = ["AXLE", "", content.title, "", ...content.paragraphs];
  if (content.rows.length > 0) {
    lines.push("");
    for (const row of content.rows) lines.push(`${row.label}: ${row.value}`);
  }
  lines.push("", `${content.ctaLabel}: ${content.ctaUrl}`, "");
  lines.push(
    "You're receiving this transactional message because of activity on your Axle account.",
  );
  lines.push(`Need help? Contact ${config.supportEmail}.`);
  lines.push(`Axle · ${config.appUrl}`);
  return lines.join("\n");
}

function cloudJobTitle(state: CloudJobResultState): string {
  switch (state) {
    case "completed":
      return "Cloud job completed";
    case "failed":
      return "Cloud job failed";
    case "cancelled":
      return "Cloud job cancelled";
    case "interrupted":
      return "Cloud job interrupted";
  }
}

function cloudJobStatusLabel(state: CloudJobResultState): string {
  switch (state) {
    case "completed":
      return "Completed";
    case "failed":
      return "Failed";
    case "cancelled":
      return "Cancelled";
    case "interrupted":
      return "Interrupted";
  }
}

function cleanInline(value: string, maxLength: number): string {
  const normalized = value.replace(/[\r\n\t]+/gu, " ").trim();
  const clipped = normalized.slice(0, maxLength);
  return clipped || "Axle";
}

export function formatUtcTimestamp(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  const pad = (number: number) => String(number).padStart(2, "0");
  return `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())} ${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())} UTC`;
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function normalizeEmail(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const normalized = value.trim().toLowerCase();
  if (
    normalized.length === 0 ||
    normalized.length > 254 ||
    !/^[^\s@]+@[^\s@]+\.[^\s@]+$/u.test(normalized)
  ) {
    return null;
  }
  return normalized;
}

function extractPlainEmail(value: string): string | null {
  const angle = /<([^<>\s]+@[^<>\s]+)>$/u.exec(value)?.[1];
  const candidate = (angle ?? value).trim();
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/u.test(candidate) ? candidate : null;
}

function normalizeBaseUrl(value: string, name: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${name} must be an https URL.`);
  }
  if (url.protocol !== "https:" || url.search || url.hash) {
    throw new Error(`${name} must be an https URL.`);
  }
  return value.replace(/\/+$/u, "");
}

function displayHost(value: string): string {
  try {
    return new URL(value).host;
  } catch {
    return value;
  }
}
