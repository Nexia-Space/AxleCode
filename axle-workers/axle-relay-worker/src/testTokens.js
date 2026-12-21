const encoder = new TextEncoder();

export const base64url = (bytes) =>
  Buffer.from(bytes).toString("base64").replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/u, "");

export async function generateTestKeyPair() {
  const keyPair = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
  const publicJwk = await crypto.subtle.exportKey("jwk", keyPair.publicKey);
  return { ...keyPair, publicJwk };
}

export async function makeRelayToken(input = {}, options = {}) {
  const keys = options.keys ?? (await generateTestKeyPair());
  const role = input.role ?? "client";
  const now = Math.floor(Date.now() / 1000);
  const header = base64url(
    encoder.encode(
      JSON.stringify({
        alg: "EdDSA",
        typ: options.typ ?? (role === "environment" ? "t3-env-relay+jwt" : "t3-relay-client+jwt"),
        jwk: {
          kty: keys.publicJwk.kty,
          crv: keys.publicJwk.crv,
          x: options.jwkX ?? keys.publicJwk.x,
        },
      }),
    ),
  );
  const payload = base64url(
    encoder.encode(
      JSON.stringify({
        v: 1,
        role,
        environmentId: "env_1",
        aud: "axle-relay",
        iat: now,
        exp: now + 60,
        ...input,
      }),
    ),
  );
  const signature = await crypto.subtle.sign(
    "Ed25519",
    keys.privateKey,
    encoder.encode(`${header}.${payload}`),
  );
  return `${header}.${payload}.${base64url(new Uint8Array(signature))}`;
}
