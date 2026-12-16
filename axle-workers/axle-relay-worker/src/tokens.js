const encoder = new TextEncoder();
const TOKEN_VERSION = 1;
const TOKEN_AUDIENCE = "axle-relay";
const TOKEN_TYPES = {
  environment: "t3-env-relay+jwt",
  client: "t3-relay-client+jwt",
};
const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+$/;

function base64UrlToBytes(value) {
  if (!BASE64URL_PATTERN.test(value)) throw new Error("relay token is not base64url");
  const padded = value.replaceAll("-", "+").replaceAll("_", "/").padEnd(Math.ceil(value.length / 4) * 4, "=");
  const binary = atob(padded);
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

function decodeJson(value) {
  return JSON.parse(new TextDecoder().decode(base64UrlToBytes(value)));
}

function isEd25519Jwk(jwk) {
  return (
    jwk !== null &&
    typeof jwk === "object" &&
    jwk.kty === "OKP" &&
    jwk.crv === "Ed25519" &&
    typeof jwk.x === "string" &&
    jwk.x.length > 0 &&
    BASE64URL_PATTERN.test(jwk.x)
  );
}

async function verifyEd25519(jwk, signature, data) {
  try {
    const key = await crypto.subtle.importKey(
      "jwk",
      { kty: jwk.kty, crv: jwk.crv, x: jwk.x },
      { name: "Ed25519" },
      false,
      ["verify"],
    );
    return await crypto.subtle.verify("Ed25519", key, signature, data);
  } catch {
    return false;
  }
}

export async function verifyRelayToken(token, options = {}) {
  if (typeof token !== "string" || token.length === 0 || token.length > 16_384) {
    return { valid: false, reason: "missing_token" };
  }
  const parts = token.split(".");
  if (parts.length !== 3 || parts.some((part) => part.length === 0)) {
    return { valid: false, reason: "malformed_token" };
  }
  const [encodedHeader, encodedPayload, encodedSignature] = parts;
  let header;
  let payload;
  let signature;
  try {
    header = decodeJson(encodedHeader);
    payload = decodeJson(encodedPayload);
    signature = base64UrlToBytes(encodedSignature);
  } catch {
    return { valid: false, reason: "malformed_token" };
  }
  if (header === null || typeof header !== "object") {
    return { valid: false, reason: "malformed_token" };
  }
  if (header.alg !== "EdDSA") return { valid: false, reason: "unsupported_algorithm" };
  if (options.role !== undefined && header.typ !== TOKEN_TYPES[options.role]) {
    return { valid: false, reason: "wrong_token_type" };
  }
  if (!isEd25519Jwk(header.jwk)) return { valid: false, reason: "missing_signing_key" };
  const verified = await verifyEd25519(
    header.jwk,
    signature,
    encoder.encode(`${encodedHeader}.${encodedPayload}`),
  );
  if (!verified) return { valid: false, reason: "bad_signature" };
  if (!payload || typeof payload !== "object") return { valid: false, reason: "malformed_token" };
  if (payload.v !== TOKEN_VERSION) return { valid: false, reason: "unsupported_token_version" };
  if (typeof payload.exp !== "number" || payload.exp * 1000 <= Date.now()) {
    return { valid: false, reason: "expired" };
  }
  if (typeof payload.iat !== "number" || payload.iat * 1000 > Date.now() + 120_000) {
    return { valid: false, reason: "invalid_issued_at" };
  }
  if (payload.aud !== TOKEN_AUDIENCE) return { valid: false, reason: "wrong_audience" };
  if (options.role !== undefined && payload.role !== options.role) {
    return { valid: false, reason: "wrong_role" };
  }
  if (typeof payload.environmentId !== "string" || payload.environmentId.length === 0) {
    return { valid: false, reason: "malformed_token" };
  }
  if (options.environmentId !== undefined && payload.environmentId !== options.environmentId) {
    return { valid: false, reason: "wrong_environment" };
  }
  return { valid: true, payload, jwkX: header.jwk.x };
}

export function requestToken(request, url) {
  const header = request.headers.get("x-relay-token");
  if (header && header.trim().length > 0) return header.trim();
  const protocols = (request.headers.get("sec-websocket-protocol") ?? "")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
  const protocol = protocols.find((value) => value.startsWith("relay-token."));
  if (protocol) return protocol.slice("relay-token.".length);
  const queryToken = url.searchParams.get("token");
  return queryToken ?? null;
}
