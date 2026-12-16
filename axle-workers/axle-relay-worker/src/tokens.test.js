import assert from "node:assert/strict";
import test from "node:test";

import { requestToken, verifyRelayToken } from "./tokens.js";
import { generateTestKeyPair, makeRelayToken } from "./testTokens.js";

const keys = await generateTestKeyPair();
const now = () => Math.floor(Date.now() / 1000);
const token = (overrides = {}, options = {}) => makeRelayToken(overrides, { keys, ...options });

test("accepts an EdDSA token signed for the expected role and environment", async () => {
  const result = await verifyRelayToken(await token(), {
    role: "client",
    environmentId: "env_1",
  });
  assert.equal(result.valid, true);
  assert.equal(result.payload.environmentId, "env_1");
  assert.equal(result.jwkX, keys.publicJwk.x);
});

test("accepts an environment token with the environment token type", async () => {
  const result = await verifyRelayToken(
    await token({ role: "environment" }, { typ: "t3-env-relay+jwt" }),
    { role: "environment" },
  );
  assert.equal(result.valid, true);
});

test("rejects a tampered signature", async () => {
  const signed = await token();
  const parts = signed.split(".");
  const tampered = `${parts[0]}.${parts[1]}.${parts[2].slice(0, -2)}xy`;
  const result = await verifyRelayToken(tampered, {});
  assert.deepEqual(result, { valid: false, reason: "bad_signature" });
});

test("reports the presented key so the edge can pin it", async () => {
  const otherKeys = await generateTestKeyPair();
  const result = await verifyRelayToken(await makeRelayToken({}, { keys: otherKeys }), {});
  assert.equal(result.valid, true);
  assert.equal(result.jwkX, otherKeys.publicJwk.x);
});

test("rejects an expired token", async () => {
  const result = await verifyRelayToken(await token({ exp: 1 }), {});
  assert.deepEqual(result, { valid: false, reason: "expired" });
});

test("rejects the wrong role, environment, token type, and audience", async () => {
  assert.equal((await verifyRelayToken(await token(), { role: "environment" })).reason, "wrong_token_type");
  assert.equal(
    (await verifyRelayToken(await token(), { environmentId: "env_2" })).reason,
    "wrong_environment",
  );
  assert.equal(
    (await verifyRelayToken(await token({ role: "environment" }, { typ: "t3-env-relay+jwt" }), {
      role: "client",
    })).reason,
    "wrong_token_type",
  );
  assert.equal((await verifyRelayToken(await token({ aud: "other" }), {})).reason, "wrong_audience");
});

test("rejects malformed tokens, unknown versions, and missing environments", async () => {
  assert.equal((await verifyRelayToken("not-a-jwt", {})).reason, "malformed_token");
  assert.equal((await verifyRelayToken(await token({ v: 2 }), {})).reason, "unsupported_token_version");
  assert.equal(
    (await verifyRelayToken(await token({ environmentId: "" }), {})).reason,
    "malformed_token",
  );
  assert.equal((await verifyRelayToken(await token({ iat: now() + 600 }), {})).reason, "invalid_issued_at");
});

test("reads the relay token from header, query, or subprotocol", () => {
  const url = new URL("https://relay.example/v1/relay/daemon?token=query-token");
  const fromQuery = new Request(url, { headers: { "sec-websocket-protocol": "relay-token.protocol-token" } });
  assert.equal(requestToken(fromQuery, url), "protocol-token");

  const fromHeader = new Request("https://relay.example/v1/relay/e/env_1/ws", {
    headers: { "x-relay-token": "header-token" },
  });
  assert.equal(requestToken(fromHeader, new URL(fromHeader.url)), "header-token");

  const fromQueryOnly = new Request("https://relay.example/v1/relay/e/env_1/ws?token=only-query");
  assert.equal(requestToken(fromQueryOnly, new URL(fromQueryOnly.url)), "only-query");
});
