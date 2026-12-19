// @effect-diagnostics nodeBuiltinImport:off globalFetch:off globalDate:off
import * as NodeCrypto from "node:crypto";

import type { BachsConfig } from "./bachsConfig.ts";

export class BachsApiError extends Error {
  readonly status: number;
  /** Machine-readable provider error code when the response carried one. */
  readonly code: string | null;
  constructor(status: number, code: string | null = null) {
    super(`Bachs request failed (${status}${code === null ? "" : ` ${code}`}).`);
    this.name = "BachsApiError";
    this.status = status;
    this.code = code;
  }
}

export interface BachsCheckoutInput {
  readonly productId: string;
  readonly planId: string;
  readonly userId: string;
  /** Optional prefilled buyer email; the hosted checkout collects it when absent. */
  readonly email: string | null;
  readonly seats: number;
  /**
   * Ad-hoc fixed price for this checkout only (a decimal string like "5.00"),
   * used for credit and run-hour top-ups where the buyer chooses the amount.
   */
  readonly amount: string | null;
  /** Ad-hoc purchase purpose echoed back in webhook metadata. */
  readonly purpose?: "credits" | "run_hours";
  /** Extra run-hours quantity for `run_hours` checkouts. */
  readonly hours?: number;
}

/** Metadata purpose marking a one-time plan-pass purchase. */
export const PLAN_PASS_PURPOSE = "plan_pass";
/** Days of paid access granted by one plan-pass purchase. */
export const PLAN_PASS_DAYS = 30;

export interface BachsPlanPassCheckoutInput {
  readonly productId: string;
  readonly planId: string;
  readonly userId: string;
  readonly email: string | null;
  /** Number of passes; the unit price is multiplied by this quantity. */
  readonly seats: number;
}

/** `POST {apiUrl}/v1/checkout-sessions` — a hosted checkout. */
export async function createBachsCheckoutSession(
  config: BachsConfig,
  input: BachsCheckoutInput,
): Promise<{ checkoutId: string; checkoutUrl: string }> {
  const body = withCheckoutOptions(config, {
    ...(input.email !== null ? { customer: { email: input.email } } : {}),
    product_cart: [
      input.amount !== null
        ? {
            product_id: input.productId,
            quantity: input.seats,
            pricing: { price_type: "fixed", amount: input.amount },
          }
        : { product_id: input.productId, quantity: input.seats },
    ],
    metadata:
      input.amount !== null
        ? {
            user_id: input.userId,
            purpose: input.purpose ?? "credits",
            usd: input.amount,
            ...(input.hours !== undefined ? { hours: String(input.hours) } : {}),
          }
        : { user_id: input.userId, plan_id: input.planId },
  });
  return postBachsCheckoutSession(config, body);
}

export interface BachsProductPrice {
  readonly currency: string;
  readonly amount: string;
  /** Exact local-currency prices configured on the product, when present. */
  readonly currencyOptions: Readonly<Record<string, string>> | null;
}

/** Reads a fixed product price so one-time passes stay in sync with the Bachs catalog. */
export async function readBachsProductPrice(
  config: BachsConfig,
  productId: string,
): Promise<BachsProductPrice> {
  let response: Response;
  try {
    response = await fetch(`${config.apiUrl}/v1/products/${encodeURIComponent(productId)}`, {
      method: "GET",
      headers: { authorization: `Bearer ${config.apiKey}` },
      signal: AbortSignal.timeout(20_000),
    });
  } catch {
    throw new BachsApiError(0);
  }
  const payload = (await response.json().catch(() => null)) as {
    error_code?: unknown;
    price?: unknown;
  } | null;
  if (!response.ok) throw new BachsApiError(response.status, readBachsErrorCode(payload));
  const price = payload?.price;
  if (price === null || typeof price !== "object" || Array.isArray(price)) {
    throw new BachsApiError(response.status);
  }
  const record = price as Record<string, unknown>;
  if (
    record.price_type !== "fixed" ||
    typeof record.currency !== "string" ||
    !/^[A-Z]{3}$/u.test(record.currency) ||
    typeof record.amount !== "string" ||
    !isBachsAmount(record.amount)
  ) {
    throw new BachsApiError(response.status);
  }
  const currencyOptions: Record<string, string> = {};
  if (Array.isArray(record.currency_options)) {
    for (const entry of record.currency_options) {
      if (entry === null || typeof entry !== "object" || Array.isArray(entry)) continue;
      const option = entry as Record<string, unknown>;
      if (
        typeof option.currency === "string" &&
        option.currency !== record.currency &&
        /^[A-Z]{3}$/u.test(option.currency) &&
        typeof option.amount === "string" &&
        isBachsAmount(option.amount)
      ) {
        currencyOptions[option.currency] = option.amount;
      }
    }
  }
  return {
    currency: record.currency,
    amount: record.amount,
    currencyOptions: Object.keys(currencyOptions).length > 0 ? currencyOptions : null,
  };
}

/**
 * One-time plan pass checkout.
 *
 * Bachs subscriptions only support recurring billing on saved USD cards and
 * are refused when the account lacks that capability. A raw-priced one-time
 * checkout is accepted instead and the hosted page can use every one-time
 * corridor the account has enabled (local cards, bank transfer, OPay, crypto,
 * and wallets). The webhook grants the plan for `PLAN_PASS_DAYS` days.
 */
export async function createBachsPlanPassCheckoutSession(
  config: BachsConfig,
  input: BachsPlanPassCheckoutInput,
): Promise<{ checkoutId: string; checkoutUrl: string }> {
  const price = await readBachsProductPrice(config, input.productId);
  const currencyOptions =
    price.currencyOptions === null
      ? null
      : Object.fromEntries(
          Object.entries(price.currencyOptions).map(([currency, amount]) => [
            currency,
            multiplyBachsAmount(amount, input.seats),
          ]),
        );
  const body = withCheckoutOptions(config, {
    ...(input.email !== null ? { customer: { email: input.email } } : {}),
    pricing: {
      currency: price.currency,
      amount: multiplyBachsAmount(price.amount, input.seats),
      ...(currencyOptions !== null ? { currency_options: currencyOptions } : {}),
    },
    metadata: {
      user_id: input.userId,
      plan_id: input.planId,
      purpose: PLAN_PASS_PURPOSE,
      ...(input.seats !== 1 ? { seats: String(input.seats) } : {}),
    },
  });
  return postBachsCheckoutSession(config, body);
}

function withCheckoutOptions(
  config: BachsConfig,
  fields: Record<string, unknown>,
): Record<string, unknown> {
  const body = { ...fields };
  if (config.successUrl !== null) body.success_url = config.successUrl;
  if (config.cancelUrl !== null) body.cancel_url = config.cancelUrl;
  if (config.paymentMethodTypes !== null) body.payment_method_types = config.paymentMethodTypes;
  return body;
}

async function postBachsCheckoutSession(
  config: BachsConfig,
  body: Record<string, unknown>,
): Promise<{ checkoutId: string; checkoutUrl: string }> {
  let response: Response;
  try {
    response = await fetch(`${config.apiUrl}/v1/checkout-sessions`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${config.apiKey}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(20_000),
    });
  } catch {
    throw new BachsApiError(0);
  }
  const payload = (await response.json().catch(() => null)) as {
    checkout_id?: unknown;
    checkout_url?: unknown;
    error_code?: unknown;
  } | null;
  if (!response.ok) {
    throw new BachsApiError(response.status, readBachsErrorCode(payload));
  }
  if (typeof payload?.checkout_id !== "string" || typeof payload?.checkout_url !== "string") {
    throw new BachsApiError(response.status);
  }
  return { checkoutId: payload.checkout_id, checkoutUrl: payload.checkout_url };
}

function readBachsErrorCode(payload: unknown): string | null {
  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) return null;
  const code = (payload as { error_code?: unknown }).error_code;
  return typeof code === "string" && /^[A-Za-z0-9_.-]{1,64}$/u.test(code) ? code : null;
}

function isBachsAmount(value: string): boolean {
  return /^\d{1,9}(?:\.\d{1,2})?$/u.test(value) && Number(value) > 0;
}

function multiplyBachsAmount(amount: string, quantity: number): string {
  if (!Number.isSafeInteger(quantity) || quantity < 1) {
    throw new Error("Bachs quantity must be a positive integer.");
  }
  const match = /^(\d{1,9})(?:\.(\d{1,2}))?$/u.exec(amount);
  if (match?.[1] === undefined) throw new Error("Bachs returned an invalid amount.");
  const fraction = (match[2] ?? "").padEnd(2, "0");
  const minor = BigInt(match[1]) * BigInt(100) + BigInt(fraction);
  const total = minor * BigInt(quantity);
  return `${total / BigInt(100)}.${String(total % BigInt(100)).padStart(2, "0")}`;
}

export interface BachsWebhookEvent {
  readonly eventId: string;
  readonly eventType: string;
  readonly userId: string | null;
  readonly planId: string | null;
  readonly providerReference: string | null;
  /** `"credits"` or `"run_hours"` for one-time top-up checkouts; null for subscriptions. */
  readonly purpose: string | null;
  /** The USD amount a credits checkout was created with, from our own metadata. */
  readonly usd: number | null;
  /** The run-hours quantity a run-hours checkout was created with. */
  readonly hours: number | null;
  readonly checkoutId: string | null;
  readonly reference: string | null;
}

/** Strictly reads the fields the billing route acts on; null when unusable. */
export function readBachsWebhookEvent(payload: unknown): BachsWebhookEvent | null {
  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) return null;
  const record = payload as Record<string, unknown>;
  const eventId = record.id;
  const eventType = record.type;
  if (typeof eventId !== "string" || !/^[A-Za-z0-9_.-]{1,128}$/u.test(eventId)) return null;
  if (typeof eventType !== "string" || !/^[A-Za-z0-9_.-]{1,128}$/u.test(eventType)) return null;

  const data =
    record.data !== null && typeof record.data === "object" && !Array.isArray(record.data)
      ? (record.data as Record<string, unknown>)
      : {};
  const metadata =
    data.metadata !== null && typeof data.metadata === "object" && !Array.isArray(data.metadata)
      ? (data.metadata as Record<string, unknown>)
      : {};
  const userId =
    typeof metadata.user_id === "string" &&
    /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/u.test(metadata.user_id)
      ? metadata.user_id
      : null;
  const planId =
    typeof metadata.plan_id === "string" && /^[a-z0-9][a-z0-9_-]{0,63}$/u.test(metadata.plan_id)
      ? metadata.plan_id
      : null;
  const purpose =
    typeof metadata.purpose === "string" && /^[a-z0-9][a-z0-9_-]{0,63}$/u.test(metadata.purpose)
      ? metadata.purpose
      : null;
  // The amount is echoed back from what our own checkout set, so the credit
  // grant cannot be inflated by a buyer-side currency or amount change.
  const usd =
    typeof metadata.usd === "string" && /^\d{1,7}(?:\.\d{1,2})?$/u.test(metadata.usd)
      ? Number(metadata.usd)
      : null;
  const hoursCandidate =
    typeof metadata.hours === "string" && /^\d{1,4}$/u.test(metadata.hours)
      ? Number(metadata.hours)
      : typeof metadata.hours === "number"
        ? metadata.hours
        : null;
  const hours =
    hoursCandidate !== null && Number.isSafeInteger(hoursCandidate) && hoursCandidate > 0
      ? hoursCandidate
      : null;
  const reference =
    typeof data.charge_id === "string"
      ? data.charge_id
      : typeof data.payment_id === "string"
        ? data.payment_id
        : null;
  const providerReference = reference !== null && reference.length <= 256 ? reference : null;
  const checkoutId =
    typeof data.checkout_id === "string" && data.checkout_id.length <= 256
      ? data.checkout_id
      : null;
  const orderReference =
    typeof data.reference === "string" && data.reference.length <= 256 ? data.reference : null;

  return {
    eventId,
    eventType,
    userId,
    planId,
    providerReference,
    purpose,
    usd,
    hours,
    checkoutId,
    reference: orderReference,
  };
}

/**
 * Verifies the Bachs delivery signature over `"{timestamp}.{raw_body}"`.
 *
 * Prefers `X-Bachs-Signature-V2` (`t=...,v1=...`), accepting any listed `v1`
 * value so a secret rotation verifies during its overlap window, and falls back
 * to the legacy `X-Bachs-Signature` hex digest. Deliveries older than the
 * tolerance are rejected as replays.
 */
export function verifyBachsWebhookSignature(input: {
  readonly rawBody: string;
  readonly secret: string;
  readonly timestampHeader: string | null;
  readonly signatureHeader: string | null;
  readonly signatureV2Header: string | null;
  readonly nowSeconds?: number;
}): boolean {
  const toleranceSeconds = 300;
  const now = input.nowSeconds ?? Math.floor(Date.now() / 1000);

  let timestamp: number | null = null;
  const signatures: string[] = [];
  if (input.signatureV2Header !== null) {
    for (const part of input.signatureV2Header.split(",")) {
      const [key, value] = part.split("=", 2);
      if (key?.trim() === "t" && value !== undefined && /^\d+$/u.test(value.trim())) {
        timestamp = Number(value.trim());
      } else if (
        key?.trim() === "v1" &&
        value !== undefined &&
        /^[a-fA-F0-9]+$/u.test(value.trim())
      ) {
        signatures.push(value.trim().toLowerCase());
      }
    }
  }
  if (
    timestamp === null &&
    input.timestampHeader !== null &&
    /^\d+$/u.test(input.timestampHeader)
  ) {
    timestamp = Number(input.timestampHeader);
  }
  if (
    signatures.length === 0 &&
    input.signatureHeader !== null &&
    /^[a-fA-F0-9]+$/u.test(input.signatureHeader)
  ) {
    signatures.push(input.signatureHeader.toLowerCase());
  }
  if (timestamp === null || signatures.length === 0) return false;
  if (Math.abs(now - timestamp) > toleranceSeconds) return false;

  const expected = NodeCrypto.createHmac("sha256", input.secret)
    .update(`${timestamp}.${input.rawBody}`)
    .digest("hex");
  return signatures.some(
    (signature) =>
      signature.length === expected.length &&
      NodeCrypto.timingSafeEqual(Buffer.from(signature), Buffer.from(expected)),
  );
}
