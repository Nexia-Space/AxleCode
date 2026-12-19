// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import {
  BachsApiError,
  PLAN_PASS_PURPOSE,
  createBachsCheckoutSession,
  createBachsPlanPassCheckoutSession,
  readBachsProductPrice,
  readBachsWebhookEvent,
  verifyBachsWebhookSignature,
} from "./bachs.ts";
import type { BachsConfig } from "./bachsConfig.ts";

const secret = "whsec_testsecret123";
const nowSeconds = 1_760_000_000;

function sign(rawBody: string, timestamp = nowSeconds, signingSecret = secret): string {
  return NodeCrypto.createHmac("sha256", signingSecret)
    .update(`${timestamp}.${rawBody}`)
    .digest("hex");
}

const config: BachsConfig = {
  apiKey: "sk_sandbox_test123",
  apiUrl: "https://sandbox-api.bachs.io",
  products: {
    pro: "prod_pro123",
    "pro-plus": "prod_proplus123",
    credits: "prod_credits123",
    "run-hours": "prod_runhours123",
  },
  webhookSecret: secret,
  successUrl: null,
  cancelUrl: null,
  paymentMethodTypes: null,
};

describe("Bachs webhook signatures", () => {
  const rawBody = JSON.stringify({ id: "evt_1", type: "collection.succeeded" });
  it("accepts a fresh V2 signature and the legacy header pair", () => {
    expect(
      verifyBachsWebhookSignature({
        rawBody,
        secret,
        timestampHeader: null,
        signatureHeader: null,
        signatureV2Header: `t=${nowSeconds},v1=${sign(rawBody)}`,
        nowSeconds,
      }),
    ).toBe(true);
    expect(
      verifyBachsWebhookSignature({
        rawBody,
        secret,
        timestampHeader: String(nowSeconds),
        signatureHeader: sign(rawBody).toUpperCase(),
        signatureV2Header: null,
        nowSeconds,
      }),
    ).toBe(true);
  });
  it("accepts any listed v1 value so rotated secrets verify during overlap", () => {
    const previous = sign(rawBody, nowSeconds, "whsec_previous123");
    expect(
      verifyBachsWebhookSignature({
        rawBody,
        secret,
        timestampHeader: null,
        signatureHeader: null,
        signatureV2Header: `t=${nowSeconds},v1=${previous},v1=${sign(rawBody)}`,
        nowSeconds,
      }),
    ).toBe(true);
  });
  it("rejects tampered bodies, wrong secrets, stale timestamps and malformed headers", () => {
    const cases = [
      { signatureV2Header: `t=${nowSeconds},v1=${sign(`${rawBody} `)}`, now: nowSeconds },
      {
        signatureV2Header: `t=${nowSeconds},v1=${sign(rawBody, nowSeconds, "whsec_other123")}`,
        now: nowSeconds,
      },
      {
        signatureV2Header: `t=${nowSeconds - 301},v1=${sign(rawBody, nowSeconds - 301)}`,
        now: nowSeconds,
      },
      { signatureV2Header: `v1=${sign(rawBody)}`, now: nowSeconds },
      { signatureV2Header: null, now: nowSeconds },
    ];
    for (const entry of cases) {
      expect(
        verifyBachsWebhookSignature({
          rawBody,
          secret,
          timestampHeader: null,
          signatureHeader: null,
          signatureV2Header: entry.signatureV2Header,
          nowSeconds: entry.now,
        }),
      ).toBe(false);
    }
    expect(
      verifyBachsWebhookSignature({
        rawBody,
        secret,
        timestampHeader: "not-a-number",
        signatureHeader: sign(rawBody),
        signatureV2Header: null,
        nowSeconds,
      }),
    ).toBe(false);
  });
});

describe("Bachs webhook payload parsing", () => {
  it("reads the subscription metadata contract and the provider reference", () => {
    expect(
      readBachsWebhookEvent({
        id: "evt_1234567890abcdef",
        type: "collection.succeeded",
        data: {
          charge_id: "chg_1234567890abcdef",
          metadata: { user_id: "user_2abc", plan_id: "pro" },
        },
      }),
    ).toEqual({
      eventId: "evt_1234567890abcdef",
      eventType: "collection.succeeded",
      userId: "user_2abc",
      planId: "pro",
      providerReference: "chg_1234567890abcdef",
      purpose: null,
      usd: null,
      hours: null,
      checkoutId: null,
      reference: null,
    });
  });
  it("reads run-hour purchase metadata including the hour quantity", () => {
    expect(
      readBachsWebhookEvent({
        id: "evt_hours_1",
        type: "collection.succeeded",
        data: {
          charge_id: "chg_hours_1",
          metadata: {
            user_id: "user_2abc",
            purpose: "run_hours",
            usd: "5.00",
            hours: "10",
          },
        },
      }),
    ).toMatchObject({
      userId: "user_2abc",
      purpose: "run_hours",
      usd: 5,
      hours: 10,
      planId: null,
    });
  });
  it("rejects unusable run-hour quantities in webhook metadata", () => {
    for (const hours of ["0", "-1", "abc", "1000000", 0, -5, 1.5]) {
      expect(
        readBachsWebhookEvent({
          id: "evt_hours_bad",
          type: "collection.succeeded",
          data: { metadata: { user_id: "user_2abc", purpose: "run_hours", hours } },
        }),
      ).toMatchObject({ hours: null });
    }
  });
  it("reads credit-purchase metadata and the checkout identifiers", () => {
    expect(
      readBachsWebhookEvent({
        id: "evt_credits_1",
        type: "collection.succeeded",
        data: {
          charge_id: "chg_credits_1",
          checkout_id: "chk_credits_1",
          reference: "ORD-1",
          metadata: { user_id: "user_2abc", purpose: "credits", usd: "5.00" },
        },
      }),
    ).toMatchObject({
      purpose: "credits",
      usd: 5,
      checkoutId: "chk_credits_1",
      reference: "ORD-1",
    });
  });
  it("falls back to payment_id and tolerates missing metadata", () => {
    expect(
      readBachsWebhookEvent({
        id: "evt_2",
        type: "collection.failed",
        data: { payment_id: "pay_2", metadata: {} },
      }),
    ).toMatchObject({ userId: null, planId: null, providerReference: "pay_2" });
  });
  it("rejects unusable payloads and sanitizes invalid identifiers", () => {
    expect(readBachsWebhookEvent(null)).toBeNull();
    expect(readBachsWebhookEvent([])).toBeNull();
    expect(readBachsWebhookEvent({ id: "bad id", type: "collection.succeeded" })).toBeNull();
    expect(readBachsWebhookEvent({ id: "evt_3", type: "" })).toBeNull();
    expect(
      readBachsWebhookEvent({
        id: "evt_4",
        type: "collection.succeeded",
        data: { metadata: { user_id: "!invalid!", plan_id: "PRO", usd: "1,000.00" } },
      }),
    ).toMatchObject({ userId: null, planId: null, usd: null });
  });
});

describe("Bachs checkout sessions", () => {
  afterEach(() => vi.unstubAllGlobals());
  it("posts the product cart and metadata and returns the hosted URL", async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            checkout_id: "chk_1234567890",
            checkout_url: "https://checkout.bachs.io/c/abc",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    );
    vi.stubGlobal("fetch", fetchMock);
    const session = await createBachsCheckoutSession(config, {
      productId: "prod_proplus123",
      planId: "pro-plus",
      userId: "user_2abc",
      email: "buyer@example.com",
      seats: 3,
      amount: null,
    });
    expect(session).toEqual({
      checkoutId: "chk_1234567890",
      checkoutUrl: "https://checkout.bachs.io/c/abc",
    });
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://sandbox-api.bachs.io/v1/checkout-sessions");
    expect(init.method).toBe("POST");
    expect((init.headers as Record<string, string>).authorization).toBe(
      "Bearer sk_sandbox_test123",
    );
    expect(JSON.parse(String(init.body))).toEqual({
      customer: { email: "buyer@example.com" },
      product_cart: [{ product_id: "prod_proplus123", quantity: 3 }],
      metadata: { user_id: "user_2abc", plan_id: "pro-plus" },
    });
  });
  it("prices credit packs ad hoc and lets the hosted checkout collect the email", async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(
          JSON.stringify({ checkout_id: "chk_c", checkout_url: "https://checkout.bachs.io/c/x" }),
          {
            status: 200,
          },
        ),
    );
    vi.stubGlobal("fetch", fetchMock);
    await createBachsCheckoutSession(config, {
      productId: "prod_credits123",
      planId: "credits",
      userId: "user_2abc",
      email: null,
      seats: 1,
      amount: "7.50",
    });
    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(JSON.parse(String(init.body))).toEqual({
      product_cart: [
        {
          product_id: "prod_credits123",
          quantity: 1,
          pricing: { price_type: "fixed", amount: "7.50" },
        },
      ],
      metadata: { user_id: "user_2abc", purpose: "credits", usd: "7.50" },
    });
  });
  it("prices run-hour top-ups ad hoc and echoes the hour quantity", async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(
          JSON.stringify({ checkout_id: "chk_h", checkout_url: "https://checkout.bachs.io/c/h" }),
          { status: 200 },
        ),
    );
    vi.stubGlobal("fetch", fetchMock);
    await createBachsCheckoutSession(config, {
      productId: "prod_runhours123",
      planId: "run-hours",
      userId: "user_2abc",
      email: "buyer@example.com",
      seats: 1,
      amount: "5.00",
      purpose: "run_hours",
      hours: 10,
    });
    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(JSON.parse(String(init.body))).toEqual({
      customer: { email: "buyer@example.com" },
      product_cart: [
        {
          product_id: "prod_runhours123",
          quantity: 1,
          pricing: { price_type: "fixed", amount: "5.00" },
        },
      ],
      metadata: {
        user_id: "user_2abc",
        purpose: "run_hours",
        usd: "5.00",
        hours: "10",
      },
    });
  });
  it("prices a one-time plan pass from the product catalog with local currency options", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "GET") {
        expect(String(input)).toBe("https://sandbox-api.bachs.io/v1/products/prod_pro123");
        return Response.json({
          price: {
            price_type: "fixed",
            currency: "USD",
            amount: "20.00",
            currency_options: [
              { currency: "NGN", amount: "26999.00" },
              { currency: "USD", amount: "20.00" },
              { currency: "EUR", amount: "0" },
            ],
          },
        });
      }
      return Response.json({
        checkout_id: "chk_pass_1",
        checkout_url: "https://checkout.bachs.io/c/pass",
      });
    });
    vi.stubGlobal("fetch", fetchMock);
    const session = await createBachsPlanPassCheckoutSession(
      {
        ...config,
        successUrl: "https://axle.invalid/payment/success",
        paymentMethodTypes: ["NGN_CARD", "CRYPTO"],
      },
      {
        productId: "prod_pro123",
        planId: "pro",
        userId: "user_2abc",
        email: "buyer@example.com",
        seats: 2,
      },
    );
    expect(session).toEqual({
      checkoutId: "chk_pass_1",
      checkoutUrl: "https://checkout.bachs.io/c/pass",
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const [, getInit] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(getInit.method).toBe("GET");
    expect((getInit.headers as Record<string, string>).authorization).toBe(
      "Bearer sk_sandbox_test123",
    );
    const [postUrl, postInit] = fetchMock.mock.calls[1] as unknown as [string, RequestInit];
    expect(postUrl).toBe("https://sandbox-api.bachs.io/v1/checkout-sessions");
    expect(JSON.parse(String(postInit.body))).toEqual({
      customer: { email: "buyer@example.com" },
      pricing: {
        currency: "USD",
        amount: "40.00",
        currency_options: { NGN: "53998.00" },
      },
      metadata: {
        user_id: "user_2abc",
        plan_id: "pro",
        purpose: PLAN_PASS_PURPOSE,
        seats: "2",
      },
      success_url: "https://axle.invalid/payment/success",
      payment_method_types: ["NGN_CARD", "CRYPTO"],
    });
  });
  it("omits currency_options when a product only has a base price", async () => {
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) =>
      init?.method === "GET"
        ? Response.json({
            price: { price_type: "fixed", currency: "USD", amount: "20.00" },
          })
        : Response.json({
            checkout_id: "chk_pass_base",
            checkout_url: "https://checkout.bachs.io/c/base",
          }),
    );
    vi.stubGlobal("fetch", fetchMock);
    await createBachsPlanPassCheckoutSession(config, {
      productId: "prod_pro123",
      planId: "pro",
      userId: "user_2abc",
      email: null,
      seats: 1,
    });
    const [, postInit] = fetchMock.mock.calls[1] as unknown as [string, RequestInit];
    expect(JSON.parse(String(postInit.body))).toEqual({
      pricing: { currency: "USD", amount: "20.00" },
      metadata: { user_id: "user_2abc", plan_id: "pro", purpose: PLAN_PASS_PURPOSE },
    });
  });
  it("rejects malformed product prices and maps catalog errors without leaking bodies", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Response.json(
          { error_code: "PRODUCT_NOT_FOUND", detail: "internal detail" },
          { status: 404 },
        ),
      ),
    );
    const missing = await readBachsProductPrice(config, "prod_pro123").catch(
      (caught: unknown) => caught,
    );
    expect(missing).toMatchObject({ status: 404, code: "PRODUCT_NOT_FOUND" });
    expect((missing as Error).message).not.toContain("internal detail");

    for (const price of [
      { price_type: "custom", currency: "USD", amount: "20.00" },
      { price_type: "fixed", currency: "usd", amount: "20.00" },
      { price_type: "fixed", currency: "USD", amount: "0" },
    ]) {
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => Response.json({ price })),
      );
      await expect(readBachsProductPrice(config, "prod_pro123")).rejects.toBeInstanceOf(
        BachsApiError,
      );
    }
  });
  it("includes optional redirect and corridor fields when configured", async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(
          JSON.stringify({ checkout_id: "chk_1", checkout_url: "https://checkout.bachs.io/c/x" }),
          {
            status: 200,
          },
        ),
    );
    vi.stubGlobal("fetch", fetchMock);
    await createBachsCheckoutSession(
      {
        ...config,
        successUrl: "https://axle.invalid/payment/success",
        cancelUrl: "https://axle.invalid/payment/cancelled",
        paymentMethodTypes: ["USD_CARD"],
      },
      {
        productId: "prod_pro123",
        planId: "pro",
        userId: "user_2abc",
        email: "buyer@example.com",
        seats: 1,
        amount: null,
      },
    );
    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(JSON.parse(String(init.body))).toMatchObject({
      success_url: "https://axle.invalid/payment/success",
      cancel_url: "https://axle.invalid/payment/cancelled",
      payment_method_types: ["USD_CARD"],
    });
  });
  it("preserves the provider error code without leaking the response body", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Response.json(
          {
            detail: "internal provider detail",
            error_code: "CHECKOUT_CANNOT_SAVE_PAYMENT_METHOD",
          },
          { status: 400 },
        ),
      ),
    );
    const error = await createBachsCheckoutSession(config, {
      productId: "prod_pro123",
      planId: "pro",
      userId: "user_2abc",
      email: "buyer@example.com",
      seats: 1,
      amount: null,
    }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(BachsApiError);
    expect(error).toMatchObject({ status: 400, code: "CHECKOUT_CANNOT_SAVE_PAYMENT_METHOD" });
    expect((error as Error).message).not.toContain("internal provider detail");

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json({ error_code: "not a valid code!" }, { status: 400 })),
    );
    await expect(
      createBachsCheckoutSession(config, {
        productId: "prod_pro123",
        planId: "pro",
        userId: "user_2abc",
        email: "buyer@example.com",
        seats: 1,
        amount: null,
      }),
    ).rejects.toMatchObject({ status: 400, code: null });
  });
  it("maps provider failures to typed errors without leaking bodies", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("boom", { status: 500 })),
    );
    await expect(
      createBachsCheckoutSession(config, {
        productId: "prod_pro123",
        planId: "pro",
        userId: "user_2abc",
        email: "buyer@example.com",
        seats: 1,
        amount: null,
      }),
    ).rejects.toMatchObject({ name: "BachsApiError", status: 500 });

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ checkout_id: "chk_1" }), { status: 200 })),
    );
    await expect(
      createBachsCheckoutSession(config, {
        productId: "prod_pro123",
        planId: "pro",
        userId: "user_2abc",
        email: "buyer@example.com",
        seats: 1,
        amount: null,
      }),
    ).rejects.toBeInstanceOf(BachsApiError);

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new TypeError("fetch failed");
      }),
    );
    await expect(
      createBachsCheckoutSession(config, {
        productId: "prod_pro123",
        planId: "pro",
        userId: "user_2abc",
        email: "buyer@example.com",
        seats: 1,
        amount: null,
      }),
    ).rejects.toMatchObject({ status: 0 });
  });
});
