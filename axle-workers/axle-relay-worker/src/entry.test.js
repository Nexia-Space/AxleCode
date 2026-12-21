import assert from "node:assert/strict";
import test from "node:test";

import worker from "./entry.js";
import { generateTestKeyPair, makeRelayToken } from "./testTokens.js";

const keys = await generateTestKeyPair();
const env = (calls, pinnedX = null) => ({
  RELAY_SESSIONS: {
    idFromName: (name) => name,
    get: (name) => ({
      fetch: async (request, init) => {
        const forwardedRequest = request instanceof Request ? request : new Request(request, init);
        const url = new URL(forwardedRequest.url);
        if (url.pathname === "/__relay/key") {
          return Response.json({
            x: pinnedX ?? forwardedRequest.headers.get("x-relay-key-x"),
          });
        }
        calls.push({ name, request: forwardedRequest });
        return new Response("forwarded", { status: 200 });
      },
    }),
  },
});

const token = (overrides = {}) =>
  makeRelayToken({ role: "client", environmentId: "env_1", ...overrides }, { keys });

test("serves health", async () => {
  const response = await worker.fetch(new Request("https://relay.example/health"), env([]), {});
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true, service: "axle-relay" });
});

test("rejects a missing token", async () => {
  const response = await worker.fetch(
    new Request("https://relay.example/v1/relay/e/env_1/v1/health"),
    env([]),
    {},
  );
  assert.equal(response.status, 401);
});

test("rejects a token issued for another environment", async () => {
  const response = await worker.fetch(
    new Request("https://relay.example/v1/relay/e/env_2/v1/health", {
      headers: { "x-relay-token": await token({ environmentId: "env_1" }) },
    }),
    env([]),
    {},
  );
  assert.equal(response.status, 401);
});

test("rejects a client token whose key does not match the pinned environment key", async () => {
  const response = await worker.fetch(
    new Request("https://relay.example/v1/relay/e/env_1/v1/health", {
      headers: { "x-relay-token": await token() },
    }),
    env([], "a-different-pinned-key"),
    {},
  );
  assert.equal(response.status, 401);
  assert.match(await response.text(), /key_mismatch/u);
});

test("forwards authorized client requests with the relay path", async () => {
  const calls = [];
  const response = await worker.fetch(
    new Request("https://relay.example/v1/relay/e/env_1/v1/health?probe=1", {
      headers: { "x-relay-token": await token(), authorization: "Bearer environment-session" },
    }),
    env(calls),
    {},
  );
  assert.equal(await response.text(), "forwarded");
  const forwarded = calls[0];
  assert.equal(forwarded.name, "env_1");
  assert.equal(forwarded.request.headers.get("x-relay-role"), "client");
  assert.equal(forwarded.request.headers.get("x-relay-path"), "/v1/health?probe=1");
  assert.equal(forwarded.request.headers.get("x-relay-token"), null);
  assert.equal(forwarded.request.headers.get("authorization"), "Bearer environment-session");
});

test("allows an environment token to open the daemon socket", async () => {
  const calls = [];
  const response = await worker.fetch(
    new Request("https://relay.example/v1/relay/daemon", {
      headers: {
        upgrade: "websocket",
        "sec-websocket-protocol": `relay-token.${await makeRelayToken(
          { role: "environment", environmentId: "env_9" },
          { keys },
        )}`,
      },
    }),
    env(calls),
    {},
  );
  assert.equal(await response.text(), "forwarded");
  assert.equal(calls[0].name, "env_9");
  assert.equal(calls[0].request.headers.get("x-relay-role"), "daemon");
});
