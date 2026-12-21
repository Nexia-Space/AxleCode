/**
 * Bachs payment configuration for self-serve checkout.
 *
 * Keys are environment-scoped: `sk_sandbox_...` only works against the sandbox
 * deployment and `sk_live_...` only against production, so the API base URL is
 * derived from the key prefix rather than configured separately.
 *
 * Products: the Pro subscription plan is required. Legacy Pro+/Ultra plans and
 * the one-time credit and run-hours top-up products stay optional until their
 * products are created; checkout for a product that is not configured reports
 * `billing_not_configured`.
 */

export interface BachsConfig {
  readonly apiKey: string;
  readonly apiUrl: string;
  /** Bachs product ids, keyed by purchasable plan id (top-ups for "credits"/"run-hours"). */
  readonly products: Readonly<Record<string, string>>;
  readonly webhookSecret: string | null;
  readonly successUrl: string | null;
  readonly cancelUrl: string | null;
  readonly paymentMethodTypes: ReadonlyArray<string> | null;
}

const SANDBOX_API_URL = "https://sandbox-api.bachs.io";
const LIVE_API_URL = "https://api.bachs.io";

/**
 * Null when checkout is not configured; the billing routes then report
 * `billing_not_configured` instead of failing requests unpredictably.
 */
export function readBachsConfig(
  env: Readonly<Record<string, string | undefined>>,
): BachsConfig | null {
  const apiKey = env.AXLE_BACHS_API_KEY?.trim();
  const proProduct = env.AXLE_PRO_BACHS_PRODUCT_ID?.trim();
  // Pro+ is legacy and reuses the product originally created as Team until it
  // is renamed; blank values count as absent so the fallback still works.
  const proPlusProduct =
    env.AXLE_PRO_PLUS_BACHS_PRODUCT_ID?.trim() || env.AXLE_TEAM_BACHS_PRODUCT_ID?.trim();
  if (!apiKey || !proProduct) return null;
  if (!/^sk_(sandbox|live)_[A-Za-z0-9_-]+$/u.test(apiKey)) {
    throw new Error(
      "AXLE_BACHS_API_KEY must be a Bachs secret key (sk_sandbox_... or sk_live_...).",
    );
  }
  if (!/^prod_[A-Za-z0-9]+$/u.test(proProduct)) {
    throw new Error("AXLE_PRO_BACHS_PRODUCT_ID must be a Bachs product id.");
  }

  const optionalProduct = (value: string | undefined): string | null => {
    const trimmed = value?.trim();
    if (!trimmed) return null;
    if (!/^prod_[A-Za-z0-9]+$/u.test(trimmed)) {
      throw new Error("Bachs product ids must look like prod_...");
    }
    return trimmed;
  };
  const products: Record<string, string> = { pro: proProduct };
  const proPlusProductId = optionalProduct(proPlusProduct);
  if (proPlusProductId !== null) products["pro-plus"] = proPlusProductId;
  const ultraProduct = optionalProduct(env.AXLE_ULTRA_BACHS_PRODUCT_ID);
  if (ultraProduct !== null) products.ultra = ultraProduct;
  const creditsProduct = optionalProduct(env.AXLE_CREDITS_BACHS_PRODUCT_ID);
  if (creditsProduct !== null) products.credits = creditsProduct;
  const runHoursProduct = optionalProduct(env.AXLE_RUN_HOURS_BACHS_PRODUCT_ID);
  if (runHoursProduct !== null) products["run-hours"] = runHoursProduct;

  const webhookSecret = env.AXLE_BACHS_WEBHOOK_SECRET?.trim() || null;
  if (webhookSecret !== null && !/^whsec_[A-Za-z0-9_-]+$/u.test(webhookSecret)) {
    throw new Error("AXLE_BACHS_WEBHOOK_SECRET must be a Bachs signing secret (whsec_...).");
  }

  const configuredApiUrl = env.AXLE_BACHS_API_URL?.trim();
  const apiUrl = configuredApiUrl
    ? secureUrl(configuredApiUrl)
    : apiKey.startsWith("sk_sandbox_")
      ? SANDBOX_API_URL
      : LIVE_API_URL;

  const paymentMethods = env.AXLE_BACHS_PAYMENT_METHOD_TYPES?.trim();
  return {
    apiKey,
    apiUrl,
    products,
    webhookSecret,
    successUrl: env.AXLE_BACHS_SUCCESS_URL?.trim()
      ? secureUrl(env.AXLE_BACHS_SUCCESS_URL.trim())
      : null,
    cancelUrl: env.AXLE_BACHS_CANCEL_URL?.trim()
      ? secureUrl(env.AXLE_BACHS_CANCEL_URL.trim())
      : null,
    paymentMethodTypes:
      paymentMethods === undefined || paymentMethods === ""
        ? null
        : paymentMethods
            .split(",")
            .map((value) => value.trim())
            .filter(Boolean),
  };
}

function secureUrl(value: string): string {
  const url = new URL(value);
  if (url.protocol !== "https:") throw new Error("Bachs URLs must use https.");
  return url.toString().replace(/\/$/u, "");
}
