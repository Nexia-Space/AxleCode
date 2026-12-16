import { RelaySession } from "./session.js";
import { requestToken, verifyRelayToken } from "./tokens.js";

export { RelaySession };

const CLIENT_PATH = /^\/v1\/relay\/e\/([^/]+)(\/.*)?$/;

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

function text(body, status) {
  return new Response(body, {
    status,
    headers: { "content-type": "text/plain; charset=utf-8" },
  });
}

async function authorize(request, env, url, role, environmentId) {
  const token = requestToken(request, url);
  const result = await verifyRelayToken(token, {
    role,
    ...(environmentId === undefined ? {} : { environmentId }),
  });
  if (!result.valid) {
    return { error: text(`relay: unauthorized (${result.reason})\n`, 401) };
  }
  const claimedEnvironmentId = result.payload.environmentId;
  const pin = await checkKeyPin(env, claimedEnvironmentId, result.jwkX, role === "environment");
  if (!pin.ok) {
    return { error: text(`relay: unauthorized (${pin.reason})\n`, 401) };
  }
  return { payload: result.payload, environmentId: claimedEnvironmentId };
}

async function checkKeyPin(env, environmentId, jwkX, create) {
  const stub = env.RELAY_SESSIONS.get(env.RELAY_SESSIONS.idFromName(environmentId));
  const url = new URL("https://relay.internal/__relay/key");
  if (create) url.searchParams.set("create", "1");
  let response;
  try {
    response = await stub.fetch(url, { headers: { "x-relay-key-x": jwkX } });
  } catch {
    return { ok: false, reason: "key_pin_failed" };
  }
  if (!response.ok) return { ok: false, reason: "key_pin_failed" };
  let body;
  try {
    body = await response.json();
  } catch {
    return { ok: false, reason: "key_pin_failed" };
  }
  if (body?.x === jwkX) return { ok: true };
  return { ok: false, reason: body?.x ? "key_mismatch" : "unpinned_environment" };
}

function forward(request, env, environmentId, role, path) {
  const headers = new Headers(request.headers);
  headers.set("x-relay-role", role);
  headers.set("x-relay-environment", environmentId);
  headers.set("x-relay-path", path);
  headers.delete("x-relay-token");
  const stub = env.RELAY_SESSIONS.get(env.RELAY_SESSIONS.idFromName(environmentId));
  return stub.fetch(new Request(request, { headers }));
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (url.pathname === "/health") {
      return json({ ok: true, service: "axle-relay" });
    }

    if (url.pathname === "/v1/relay/daemon") {
      if ((request.headers.get("upgrade") ?? "").toLowerCase() !== "websocket") {
        return text("relay: daemon connections must upgrade to websocket\n", 426);
      }
      const authorized = await authorize(request, env, url, "environment");
      if (authorized.error) return authorized.error;
      return forward(request, env, authorized.environmentId, "daemon", "/ws");
    }

    const match = CLIENT_PATH.exec(url.pathname);
    if (!match) return text("relay: not found\n", 404);

    const environmentId = decodeURIComponent(match[1]);
    const authorized = await authorize(request, env, url, "client", environmentId);
    if (authorized.error) return authorized.error;

    const path = `${match[2] ?? "/"}${url.search}`;
    return forward(request, env, environmentId, "client", path);
  },
};
