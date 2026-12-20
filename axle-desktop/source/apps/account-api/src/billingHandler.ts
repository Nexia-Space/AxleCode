// @effect-diagnostics nodeBuiltinImport:off globalConsole:off globalDate:off
import { AccountAuthenticationError, type AccountPrincipal } from "./auth.ts";
import {
  BachsApiError,
  createBachsCheckoutSession,
  createBachsPlanPassCheckoutSession,
  PLAN_PASS_DAYS,
  PLAN_PASS_PURPOSE,
  readBachsWebhookEvent,
  verifyBachsWebhookSignature,
  type BachsWebhookEvent,
} from "./bachs.ts";
import type { BachsConfig } from "./bachsConfig.ts";
import { extraRunHoursPriceUsd, type BillingConfig } from "./billingConfig.ts";
import { CloudJobError, type CloudJobStore } from "./cloudStore.ts";
import {
  formatPlanName,
  sendEmailBestEffort,
  type EmailService,
  type PurchaseReceiptData,
} from "./email.ts";
import { AccountSessionAccessError } from "./errors.ts";
import { applyGatewayCredits, CREDITS_PER_USD, type GatewayCreditsConfig } from "./gateway.ts";
import { matchesInternalToken } from "./internalAuth.ts";

const PURCHASABLE_PLANS = ["pro", "pro-plus", "ultra"] as const;
type PurchasablePlan = (typeof PURCHASABLE_PLANS)[number];
const PAID_PLAN_IDS: ReadonlySet<string> = new Set(PURCHASABLE_PLANS);
/** Credit packs start at $5 and are capped far above anything a browser should send. */
const MIN_TOPUP_USD = 5;
const MAX_TOPUP_USD = 500;
/** Bachs rejects USD checkouts below $1.00, including fixed-price top-ups. */
const MIN_BACHS_CHECKOUT_USD = 1;
/** Extra run-hour packs are bounded so a single checkout stays a sane amount. */
const MIN_TOPUP_RUN_HOURS = 1;
const MAX_TOPUP_RUN_HOURS = 500;
/**
 * Provider errors that mean the Bachs account cannot offer a required payment
 * method (most often a subscription checkout without active USD card
 * capability). Retrying cannot fix these; the store owner must enable them.
 */
const PAYMENT_METHOD_UNAVAILABLE_CODES: ReadonlySet<string> = new Set([
  "ACCOUNT_NOT_ACTIVATED",
  "ACCOUNT_PAYMENT_METHODS_RESTRICTED",
  "BASE_CURRENCY_NOT_ENABLED",
  "CHECKOUT_CANNOT_SAVE_PAYMENT_METHOD",
  "CHECKOUT_HAS_NO_PAYMENT_METHOD",
  "CHECKOUT_RESTRICTION_LEAVES_NO_PAYMENT_METHOD",
  "PAYMENT_METHOD_NOT_ENABLED",
  "SUBSCRIPTION_METHOD_NOT_SUPPORTED",
]);

/**
 * Billing routes: authenticated checkout creation against Bachs (subscription
 * plans and one-time credit packs), the public Bachs webhook that applies
 * purchases, and the internal plan lookup the hosted-provider gateway uses to
 * gate paid models. The webhook and plan routes are the only routes on this
 * server that are not session-authenticated: the webhook is authenticated by
 * Bachs's HMAC signature, the plan route by the shared internal token.
 */
export function createBillingRequestHandler(options: {
  bachs: BachsConfig | null;
  billing: BillingConfig | null;
  store: CloudJobStore | null;
  gateway: GatewayCreditsConfig | null;
  email?: EmailService | null;
  internalToken: string | null;
  authenticate: (request: Request) => Promise<AccountPrincipal>;
  touchSession: (principal: AccountPrincipal) => Promise<void>;
  corsOrigin: string;
}) {
  const headers = {
    "access-control-allow-origin": options.corsOrigin,
    "access-control-allow-headers": "authorization, content-type",
    "access-control-allow-methods": "GET, POST, OPTIONS",
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  };
  const json = (status: number, payload: unknown) =>
    new Response(payload === null ? null : JSON.stringify(payload), { status, headers });
  return async (request: Request): Promise<Response | null> => {
    const url = new URL(request.url);
    if (!url.pathname.startsWith("/v1/billing/")) return null;
    if (request.method === "OPTIONS") return json(204, null);

    try {
      if (url.pathname === "/v1/billing/webhook") {
        if (request.method !== "POST") return json(404, { error: "not_found" });
        // `await` matters: returning the promise without it would let a
        // fulfilment failure escape this try and surface as a transport error.
        return await webhook(request, options);
      }

      if (url.pathname === "/v1/billing/checkout") {
        if (request.method !== "POST") return json(404, { error: "not_found" });
        const { bachs, billing, store, gateway } = options;
        if (!bachs) return json(503, { error: "billing_not_configured" });
        const principal = await options.authenticate(request);
        await options.touchSession(principal);
        const input = parseCheckout(await readJson(request));
        await options.email?.rememberEmail(principal.userId, input.email, "checkout");
        if (input.plan === "credits") {
          // One-time credit pack: priced ad hoc at the buyer's chosen amount,
          // fulfilled by the webhook crediting the gateway balance.
          const productId = bachs.products.credits;
          if (productId === undefined || gateway === null) {
            return json(503, { error: "billing_not_configured" });
          }
          const session = await createBachsCheckoutSession(bachs, {
            productId,
            planId: "credits",
            userId: principal.userId,
            email: input.email,
            seats: 1,
            amount: input.usd.toFixed(2),
          });
          return json(200, session);
        }
        if (input.plan === "run-hours") {
          // One-time run-hour top-up, sold only to plans with extra hours enabled.
          const productId = bachs.products["run-hours"];
          if (productId === undefined || !billing || !store) {
            return json(503, { error: "billing_not_configured" });
          }
          const price = Math.round(input.hours * extraRunHoursPriceUsd(billing) * 100) / 100;
          if (price < MIN_BACHS_CHECKOUT_USD) throw new CloudJobError("invalid_hours");
          const account = await store.billing(principal.userId);
          if (account.account.entitlements?.extraRunHoursEnabled !== true) {
            return json(403, { error: "run_hours_not_entitled" });
          }
          const session = await createBachsCheckoutSession(bachs, {
            productId,
            planId: "run-hours",
            userId: principal.userId,
            email: input.email,
            seats: 1,
            amount: price.toFixed(2),
            purpose: "run_hours",
            hours: input.hours,
          });
          return json(200, session);
        }
        if (!billing || !store) return json(503, { error: "billing_not_configured" });
        // Selling a plan the entitlement catalog cannot resolve would take the
        // money and grant nothing, so it is refused up front.
        if (!billing.plans.some((plan) => plan.planId === input.plan)) {
          return json(503, { error: "billing_not_configured" });
        }
        const productId = bachs.products[input.plan];
        if (productId === undefined) return json(503, { error: "billing_not_configured" });
        // Plans are sold as one-time 30-day passes whose price comes from the
        // Bachs product catalog. Unlike a recurring subscription checkout, a
        // raw-priced payment can use every one-time corridor enabled on the
        // Bachs account (local cards, bank transfer, OPay, crypto, wallets).
        const session = await createBachsPlanPassCheckoutSession(bachs, {
          productId,
          planId: input.plan,
          userId: principal.userId,
          email: input.email,
          seats: input.seats,
        });
        return json(200, session);
      }

      if (url.pathname === "/v1/billing/plan") {
        if (request.method !== "GET") return json(404, { error: "not_found" });
        const { store, internalToken } = options;
        if (!internalToken || !store) return json(503, { error: "billing_not_configured" });
        if (!(await matchesInternalToken(request, internalToken))) {
          return json(401, { error: "invalid_internal_token" });
        }
        const userId = url.searchParams.get("user_id")?.trim() ?? "";
        if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/u.test(userId)) {
          return json(400, { error: "invalid_user_id" });
        }
        const view = await store.billing(userId);
        const planId = view.account.planId;
        return json(200, {
          planId,
          paid: PAID_PLAN_IDS.has(planId),
          entitlements: view.account.entitlements,
        });
      }

      return json(404, { error: "not_found" });
    } catch (error) {
      if (
        error instanceof AccountAuthenticationError ||
        error instanceof AccountSessionAccessError
      ) {
        return json(401, { error: "unauthorized" });
      }
      if (error instanceof BachsApiError) {
        console.error("Bachs checkout failed", { status: error.status, code: error.code });
        if (error.code !== null && PAYMENT_METHOD_UNAVAILABLE_CODES.has(error.code)) {
          return json(503, { error: "billing_payment_method_unavailable" });
        }
        return json(502, { error: "billing_provider_error" });
      }
      if (error instanceof CloudJobError) {
        return json(error.code.startsWith("invalid_") ? 400 : 409, { error: error.code });
      }
      console.error("Billing request failed", { method: request.method, path: url.pathname });
      return json(500, { error: "internal_error" });
    }
  };
}

/**
 * The webhook applies purchases after Bachs confirms a payment. Both
 * applications are idempotent on the payment event id, so a failed step can
 * answer 5xx and Bachs will redeliver safely.
 */
async function webhook(
  request: Request,
  options: {
    bachs: BachsConfig | null;
    billing: BillingConfig | null;
    store: CloudJobStore | null;
    gateway: GatewayCreditsConfig | null;
    email?: EmailService | null;
  },
): Promise<Response> {
  const { bachs, billing, store, gateway, email } = options;
  const json = (status: number, payload: unknown) =>
    new Response(JSON.stringify(payload), {
      status,
      headers: {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
      },
    });
  if (!bachs || bachs.webhookSecret === null) {
    return json(503, { error: "billing_not_configured" });
  }
  const rawBody = await request.text();
  if (new TextEncoder().encode(rawBody).byteLength > 64 * 1024) {
    return json(400, { error: "invalid_request" });
  }
  const verified = verifyBachsWebhookSignature({
    rawBody,
    secret: bachs.webhookSecret,
    timestampHeader: request.headers.get("x-bachs-timestamp"),
    signatureHeader: request.headers.get("x-bachs-signature"),
    signatureV2Header: request.headers.get("x-bachs-signature-v2"),
  });
  if (!verified) return json(401, { error: "invalid_signature" });
  let payload: unknown;
  try {
    payload = JSON.parse(rawBody);
  } catch {
    return json(400, { error: "invalid_request" });
  }
  const event = readBachsWebhookEvent(payload);
  if (!event) return json(400, { error: "invalid_request" });

  if (event.purpose === "credits" && event.eventType === "collection.succeeded") {
    // A paid credit pack: credit the gateway first (idempotent on the event
    // id); the receipt in the billing tables is best-effort audit.
    if (!event.userId || event.usd === null) return json(400, { error: "invalid_request" });
    if (gateway === null) return json(503, { error: "billing_not_configured" });
    const credits = Math.round(event.usd * CREDITS_PER_USD * 1e6) / 1e6;
    await applyGatewayCredits(gateway, {
      userId: event.userId,
      amount: credits,
      bucket: "paid",
      reference: event.eventId,
    });
    let applied = false;
    if (store) {
      const result = await store.applyWebhookEvent({
        eventId: event.eventId,
        eventType: event.eventType,
        userId: null,
        planId: null,
        providerReference: event.providerReference,
      });
      applied = result.applied;
    }
    if (applied) {
      await sendPurchaseReceipt(email, event, {
        productName: "Axle credits",
        description: `Your ${formatUsdAmount(event.usd)} credit top-up`,
        rows: [
          { label: "Product", value: "Credits" },
          { label: "Amount", value: formatUsdAmount(event.usd) },
          { label: "Credits added", value: formatCreditAmount(credits) },
        ],
        reference: eventReference(event),
      });
    }
    return json(200, { received: true });
  }

  if (event.purpose === "run_hours" && event.eventType === "collection.succeeded") {
    // Paid extra run hours: add them to the user's carry-over extra-hours
    // balance idempotently on the webhook event id.
    if (
      !event.userId ||
      event.hours === null ||
      !Number.isSafeInteger(event.hours) ||
      event.hours < MIN_TOPUP_RUN_HOURS ||
      event.hours > MAX_TOPUP_RUN_HOURS
    ) {
      return json(400, { error: "invalid_request" });
    }
    if (!store) return json(503, { error: "billing_not_configured" });
    const result = await store.applyWebhookEvent({
      eventId: event.eventId,
      eventType: event.eventType,
      userId: event.userId,
      planId: null,
      providerReference: event.providerReference,
      runHoursTopupSeconds: event.hours * 3600,
    });
    if (result.applied) {
      await sendPurchaseReceipt(email, event, {
        productName: "Run hours",
        description: `Your run-hour top-up (${event.hours} hours)`,
        rows: [
          { label: "Product", value: "Extra run hours" },
          { label: "Hours added", value: `${event.hours} hours` },
          ...(event.usd !== null ? [{ label: "Amount", value: formatUsdAmount(event.usd) }] : []),
        ],
        reference: eventReference(event),
      });
    }
    return json(200, { received: true });
  }

  if (event.purpose === PLAN_PASS_PURPOSE) {
    // A paid one-time plan pass: grant the plan for PLAN_PASS_DAYS days and
    // refresh the plan's gateway allowance. Both steps are idempotent on the
    // event id, so retries after a partial failure complete the remainder.
    if (event.eventType !== "collection.succeeded") return json(200, { received: true });
    if (event.userId === null || event.planId === null) {
      return json(400, { error: "invalid_request" });
    }
    if (!store) return json(503, { error: "billing_not_configured" });
    if (gateway !== null) {
      const gatewayCredits =
        billing?.plans.find((plan) => plan.planId === event.planId)?.gatewayCredits ?? 0;
      if (gatewayCredits > 0) {
        await applyGatewayCredits(gateway, {
          userId: event.userId,
          amount: gatewayCredits,
          bucket: "plan",
          reference: event.eventId,
        });
      }
    }
    const result = await store.applyWebhookEvent({
      eventId: event.eventId,
      eventType: event.eventType,
      userId: event.userId,
      planId: event.planId,
      providerReference: event.providerReference,
      planPassDays: PLAN_PASS_DAYS,
    });
    if (result.applied) {
      const planName = formatPlanName(event.planId);
      await sendPurchaseReceipt(email, event, {
        productName: `${planName} plan pass`,
        description: `Your ${PLAN_PASS_DAYS}-day ${planName} plan pass`,
        rows: [
          { label: "Plan", value: planName },
          { label: "Duration", value: `${PLAN_PASS_DAYS} days` },
        ],
        reference: eventReference(event),
      });
    }
    return json(200, { received: true });
  }
  if (!store) return json(503, { error: "billing_not_configured" });
  // Recurring subscription payment: set the plan's gateway credit allowance
  // first, then record the subscription — both idempotent, so a redelivery
  // after a partial failure completes what is missing without repeating what
  // already applied.
  if (
    event.eventType === "collection.succeeded" &&
    event.userId !== null &&
    event.planId !== null &&
    gateway !== null
  ) {
    const gatewayCredits =
      billing?.plans.find((plan) => plan.planId === event.planId)?.gatewayCredits ?? 0;
    if (gatewayCredits > 0) {
      await applyGatewayCredits(gateway, {
        userId: event.userId,
        amount: gatewayCredits,
        bucket: "plan",
        reference: event.eventId,
      });
    }
  }
  const result = await store.applyWebhookEvent({
    eventId: event.eventId,
    eventType: event.eventType,
    userId: event.userId,
    planId: event.planId,
    providerReference: event.providerReference,
  });
  if (
    result.applied &&
    event.eventType === "collection.succeeded" &&
    event.userId !== null &&
    event.planId !== null
  ) {
    const planName = formatPlanName(event.planId);
    await sendPurchaseReceipt(email, event, {
      productName: `${planName} subscription`,
      description: `Your ${planName} subscription payment`,
      rows: [
        { label: "Plan", value: planName },
        { label: "Status", value: "Active" },
      ],
      reference: eventReference(event),
    });
  }
  // Acknowledged even for duplicates and unhandled types so the provider
  // stops retrying; fulfilment state is authoritative in the database.
  return json(200, { received: true });
}

async function sendPurchaseReceipt(
  email: EmailService | null | undefined,
  event: BachsWebhookEvent,
  data: Omit<PurchaseReceiptData, "occurredAt">,
): Promise<void> {
  if (!email || event.eventType !== "collection.succeeded" || event.userId === null) return;
  await sendEmailBestEffort(email, {
    userId: event.userId,
    dedupeKey: `receipt:${event.eventId}`,
    message: {
      template: "purchase_receipt",
      data: { ...data, occurredAt: new Date().toISOString() },
    },
  });
}

function eventReference(event: BachsWebhookEvent): string | null {
  return event.providerReference ?? event.reference ?? null;
}

function formatUsdAmount(amount: number): string {
  return `$${amount.toFixed(2)} USD`;
}

function formatCreditAmount(amount: number): string {
  const rounded = Math.round(amount * 1e6) / 1e6;
  const [whole = "0", fraction] = String(rounded).split(".");
  const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/gu, ",");
  return `${fraction ? `${grouped}.${fraction}` : grouped} credits`;
}

function parseCheckout(
  body: Record<string, unknown>,
):
  | { plan: PurchasablePlan; seats: number; email: string | null; usd: null }
  | { plan: "credits"; seats: 1; email: string | null; usd: number }
  | { plan: "run-hours"; seats: 1; email: string | null; hours: number } {
  const { plan, seats, email, usd, hours } = body;
  if (plan === "run-hours") {
    if (
      typeof hours !== "number" ||
      !Number.isSafeInteger(hours) ||
      hours < MIN_TOPUP_RUN_HOURS ||
      hours > MAX_TOPUP_RUN_HOURS
    ) {
      throw new CloudJobError("invalid_hours");
    }
    return { plan: "run-hours", seats: 1, email: parseEmail(email), hours };
  }
  const parsedEmail = parseEmail(email);
  if (plan === "credits") {
    if (typeof usd !== "number") throw new CloudJobError("invalid_amount");
    const amount = usd;
    if (
      !Number.isFinite(amount) ||
      Math.round(amount * 100) !== amount * 100 ||
      amount < MIN_TOPUP_USD ||
      amount > MAX_TOPUP_USD
    ) {
      throw new CloudJobError("invalid_amount");
    }
    return { plan: "credits", seats: 1, email: parsedEmail, usd: amount };
  }
  if (typeof plan !== "string" || !PURCHASABLE_PLANS.includes(plan as PurchasablePlan)) {
    throw new CloudJobError("invalid_plan");
  }
  if (seats === undefined)
    return { plan: plan as PurchasablePlan, seats: 1, email: parsedEmail, usd: null };
  if (!Number.isSafeInteger(seats) || (seats as number) < 1 || (seats as number) > 100) {
    throw new CloudJobError("invalid_seats");
  }
  return { plan: plan as PurchasablePlan, seats: seats as number, email: parsedEmail, usd: null };
}

function parseEmail(email: unknown): string | null {
  if (typeof email !== "undefined" && typeof email !== "string") {
    throw new CloudJobError("invalid_email");
  }
  if (typeof email === "string") {
    if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/u.test(email)) {
      throw new CloudJobError("invalid_email");
    }
  }
  return typeof email === "string" ? email : null;
}

async function readJson(request: Request): Promise<Record<string, unknown>> {
  const body = await request.text();
  if (new TextEncoder().encode(body).byteLength > 64 * 1024) {
    throw new CloudJobError("invalid_request");
  }
  try {
    const parsed: unknown = JSON.parse(body);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error();
    return parsed as Record<string, unknown>;
  } catch {
    throw new CloudJobError("invalid_request");
  }
}
