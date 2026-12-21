/**
 * Pushes Axle's transactional emails to Resend as published templates.
 *
 * Requires a Resend API key with template access (a send-only key is not
 * enough). Usage from apps/account-api or the source workspace:
 *
 *   RESEND_API_KEY=re_full_access node scripts/push-resend-templates.ts
 *
 * The script upserts by template alias, then publishes each template.
 */
import * as NodeProcess from "node:process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import {
  DEFAULT_EMAIL_APP_URL,
  DEFAULT_EMAIL_FROM,
  DEFAULT_EMAIL_LOGO_URL,
  DEFAULT_EMAIL_REPLY_TO,
  DEFAULT_RESEND_API_URL,
  renderEmailMessage,
  type EmailConfig,
  type EmailMessage,
} from "../src/email.ts";

function loadKey(): string {
  const fromEnv = NodeProcess.env.RESEND_API_KEY?.trim();
  if (fromEnv) return fromEnv;
  for (const candidate of [
    NodePath.resolve(process.cwd(), "../apps/account-api/.env.local"),
    NodePath.resolve(process.cwd(), ".env.local"),
    NodePath.resolve(process.cwd(), "../../.env.local"),
    NodePath.resolve(process.cwd(), "../.env.local"),
  ]) {
    if (NodeFS.existsSync(candidate)) {
      const text = NodeFS.readFileSync(candidate, "utf8");
      const m = text.match(/^RESEND_API_KEY=(.*)$/m);
      if (m?.[1]?.trim()) return m[1].trim();
    }
  }
  throw new Error("RESEND_API_KEY is required.");
}

const config: EmailConfig = {
  apiKey: "",
  from: DEFAULT_EMAIL_FROM,
  replyTo: DEFAULT_EMAIL_REPLY_TO,
  supportEmail: DEFAULT_EMAIL_REPLY_TO,
  appUrl: DEFAULT_EMAIL_APP_URL,
  apiUrl: DEFAULT_RESEND_API_URL,
  logoUrl: DEFAULT_EMAIL_LOGO_URL,
};

type TemplateCase = {
  name: string;
  alias: string;
  message: EmailMessage;
  variables: ReadonlyArray<{ key: string; sentinel: string; type: "string" }>;
};

const cases: ReadonlyArray<TemplateCase> = [
  {
    name: "Axle — Welcome",
    alias: "axle_welcome",
    message: { template: "welcome", data: { displayName: "@@DISPLAY_NAME@@" } },
    variables: [{ key: "DISPLAY_NAME", sentinel: "@@DISPLAY_NAME@@", type: "string" }],
  },
  {
    name: "Axle — Purchase receipt",
    alias: "axle_purchase_receipt",
    message: {
      template: "purchase_receipt",
      data: {
        productName: "@@PRODUCT_NAME@@",
        description: "@@DESCRIPTION@@",
        rows: [
          { label: "@@ROW_LABEL@@", value: "@@ROW_VALUE@@" },
          { label: "@@ROW_LABEL_2@@", value: "@@ROW_VALUE_2@@" },
        ],
        reference: "@@REFERENCE@@",
        occurredAt: "@@OCCURRED_AT@@",
      },
    },
    variables: [
      { key: "PRODUCT_NAME", sentinel: "@@PRODUCT_NAME@@", type: "string" },
      { key: "DESCRIPTION", sentinel: "@@DESCRIPTION@@", type: "string" },
      { key: "ROW_LABEL", sentinel: "@@ROW_LABEL@@", type: "string" },
      { key: "ROW_VALUE", sentinel: "@@ROW_VALUE@@", type: "string" },
      { key: "ROW_LABEL_2", sentinel: "@@ROW_LABEL_2@@", type: "string" },
      { key: "ROW_VALUE_2", sentinel: "@@ROW_VALUE_2@@", type: "string" },
      { key: "REFERENCE", sentinel: "@@REFERENCE@@", type: "string" },
      { key: "OCCURRED_AT", sentinel: "@@OCCURRED_AT@@", type: "string" },
    ],
  },
  {
    name: "Axle — Plan pass ending",
    alias: "axle_plan_pass_ending",
    message: {
      template: "plan_pass_ending",
      data: {
        planId: "@@PLAN_ID@@",
        planName: "@@PLAN_NAME@@",
        expiresAt: "@@EXPIRES_AT@@",
        daysRemaining: 3,
      },
    },
    variables: [
      { key: "PLAN_ID", sentinel: "@@PLAN_ID@@", type: "string" },
      { key: "PLAN_NAME", sentinel: "@@PLAN_NAME@@", type: "string" },
      { key: "EXPIRES_AT", sentinel: "@@EXPIRES_AT@@", type: "string" },
    ],
  },
  {
    name: "Axle — Plan pass expired",
    alias: "axle_plan_pass_expired",
    message: {
      template: "plan_pass_expired",
      data: { planId: "@@PLAN_ID@@", planName: "@@PLAN_NAME@@", expiredAt: "@@EXPIRED_AT@@" },
    },
    variables: [
      { key: "PLAN_ID", sentinel: "@@PLAN_ID@@", type: "string" },
      { key: "PLAN_NAME", sentinel: "@@PLAN_NAME@@", type: "string" },
      { key: "EXPIRED_AT", sentinel: "@@EXPIRED_AT@@", type: "string" },
    ],
  },
  {
    name: "Axle — Cloud job result",
    alias: "axle_cloud_job_result",
    message: {
      template: "cloud_job_result",
      data: {
        jobId: "@@JOB_ID@@",
        state: "completed",
        repository: "@@REPOSITORY@@",
        failureReason: "@@FAILURE_REASON@@",
        finishedAt: "@@FINISHED_AT@@",
      },
    },
    variables: [
      { key: "JOB_ID", sentinel: "@@JOB_ID@@", type: "string" },
      { key: "REPOSITORY", sentinel: "@@REPOSITORY@@", type: "string" },
      { key: "FAILURE_REASON", sentinel: "@@FAILURE_REASON@@", type: "string" },
      { key: "FINISHED_AT", sentinel: "@@FINISHED_AT@@", type: "string" },
    ],
  },
  {
    name: "Axle — Schedule failed",
    alias: "axle_schedule_failed",
    message: {
      template: "schedule_failed",
      data: {
        scheduleTitle: "@@SCHEDULE_TITLE@@",
        scheduleId: "@@SCHEDULE_ID@@",
        reason: "@@REASON@@",
        occurredAt: "@@OCCURRED_AT@@",
      },
    },
    variables: [
      { key: "SCHEDULE_TITLE", sentinel: "@@SCHEDULE_TITLE@@", type: "string" },
      { key: "SCHEDULE_ID", sentinel: "@@SCHEDULE_ID@@", type: "string" },
      { key: "REASON", sentinel: "@@REASON@@", type: "string" },
      { key: "OCCURRED_AT", sentinel: "@@OCCURRED_AT@@", type: "string" },
    ],
  },
  {
    name: "Axle — Usage exhausted",
    alias: "axle_usage_exhausted",
    message: {
      template: "usage_exhausted",
      data: {
        kind: "credits",
        detail: "@@DETAIL@@",
        actionHint: "@@ACTION_HINT@@",
        occurredAt: "@@OCCURRED_AT@@",
      },
    },
    variables: [
      { key: "DETAIL", sentinel: "@@DETAIL@@", type: "string" },
      { key: "ACTION_HINT", sentinel: "@@ACTION_HINT@@", type: "string" },
      { key: "OCCURRED_AT", sentinel: "@@OCCURRED_AT@@", type: "string" },
    ],
  },
  {
    name: "Axle — Integration disconnected",
    alias: "axle_integration_disconnected",
    message: {
      template: "integration_disconnected",
      data: { integrationName: "@@INTEGRATION_NAME@@", disconnectedAt: "@@DISCONNECTED_AT@@" },
    },
    variables: [
      { key: "INTEGRATION_NAME", sentinel: "@@INTEGRATION_NAME@@", type: "string" },
      { key: "DISCONNECTED_AT", sentinel: "@@DISCONNECTED_AT@@", type: "string" },
    ],
  },
  {
    name: "Axle — New sign-in",
    alias: "axle_new_signin",
    message: {
      template: "new_signin",
      data: { providerName: "@@PROVIDER_NAME@@", occurredAt: "@@OCCURRED_AT@@" },
    },
    variables: [
      { key: "PROVIDER_NAME", sentinel: "@@PROVIDER_NAME@@", type: "string" },
      { key: "OCCURRED_AT", sentinel: "@@OCCURRED_AT@@", type: "string" },
    ],
  },
  {
    name: "Axle — Account deleted",
    alias: "axle_account_deleted",
    message: { template: "account_deleted", data: { deletedAt: "@@DELETED_AT@@" } },
    variables: [{ key: "DELETED_AT", sentinel: "@@DELETED_AT@@", type: "string" }],
  },
];

async function request<T>(
  url: string,
  key: string,
  init: RequestInit = {},
): Promise<{ ok: boolean; status: number; body: T }> {
  const response = await fetch(url, {
    ...init,
    headers: {
      authorization: `Bearer ${key}`,
      "content-type": "application/json",
      ...(init.headers ?? {}),
    },
  });
  const body = (await response.json().catch(() => ({}))) as T;
  return { ok: response.ok, status: response.status, body };
}

async function main() {
  const key = loadKey();
  const apiUrl = NodeProcess.env.RESEND_API_URL?.trim() || DEFAULT_RESEND_API_URL;
  for (const item of cases) {
    const rendered = renderEmailMessage(config, item.message);
    let html = rendered.html;
    let text = rendered.text;
    const variables = item.variables.map((variable) => ({
      key: variable.key,
      type: variable.type,
      fallbackValue: "",
    }));
    for (const variable of item.variables) {
      html = html.replaceAll(variable.sentinel, `{{{${variable.key}}}}`);
      text = text.replaceAll(variable.sentinel, `{{{${variable.key}}}}`);
    }
    const payload = {
      name: item.name,
      alias: item.alias,
      subject: rendered.subject,
      html,
      text,
      variables,
    };
    const target = `${apiUrl}/templates/${encodeURIComponent(item.alias)}`;
    const patch = await request<Record<string, unknown>>(target, key, {
      method: "PATCH",
      body: JSON.stringify(payload),
    });
    let idOrAlias: string | null = null;
    if (patch.ok) {
      const data = (patch.body.data ?? patch.body) as { id?: string };
      idOrAlias = data?.id ?? item.alias;
      console.log(`updated ${item.alias}`);
    } else if (patch.status === 404) {
      const created = await request<Record<string, unknown>>(`${apiUrl}/templates`, key, {
        method: "POST",
        body: JSON.stringify(payload),
      });
      if (!created.ok)
        throw new Error(`create ${item.alias} failed: ${JSON.stringify(created.body)}`);
      const data = (created.body.data ?? created.body) as { id?: string };
      idOrAlias = data?.id ?? item.alias;
      console.log(`created ${item.alias}`);
    } else {
      throw new Error(`update ${item.alias} failed: ${JSON.stringify(patch.body)}`);
    }
    const publish = await request<Record<string, unknown>>(
      `${apiUrl}/templates/${encodeURIComponent(idOrAlias ?? item.alias)}/publish`,
      key,
      { method: "POST" },
    );
    if (!publish.ok)
      throw new Error(`publish ${item.alias} failed: ${JSON.stringify(publish.body)}`);
    console.log(`published ${item.alias} (${idOrAlias ?? item.alias})`);
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  NodeProcess.exit(1);
});
