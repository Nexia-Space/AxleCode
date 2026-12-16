import * as Effect from "effect/Effect";
import * as Clock from "effect/Clock";
import type { RelayJwtError } from "@axle/shared/relayJwt";
import { signRelayJwtWithJwk } from "@axle/shared/relayJwt";

export const RELAY_TOKEN_AUDIENCE = "axle-relay";
export const RELAY_ENVIRONMENT_TOKEN_TYP = "t3-env-relay+jwt";
export const RELAY_CLIENT_TOKEN_TYP = "t3-relay-client+jwt";

export interface RelayJwk {
  readonly kty: string;
  readonly crv: string;
  readonly x: string;
}

export type RelayTokenKind = "environment" | "client";

export interface RelayTokenIssuer {
  readonly jwk: RelayJwk;
  readonly issue: (
    kind: RelayTokenKind,
    environmentId: string,
    ttlSeconds: number,
  ) => Effect.Effect<string, RelayJwtError>;
}

export function makeRelayTokenIssuer(input: {
  readonly privateKey: string;
  readonly jwk: RelayJwk;
}): RelayTokenIssuer {
  const issue = (kind: RelayTokenKind, environmentId: string, ttlSeconds: number) =>
    Effect.gen(function* () {
      const issuedAt = Math.floor((yield* Clock.currentTimeMillis) / 1_000);
      return yield* signRelayJwtWithJwk({
        privateKey: input.privateKey,
        jwk: input.jwk,
        typ: kind === "environment" ? RELAY_ENVIRONMENT_TOKEN_TYP : RELAY_CLIENT_TOKEN_TYP,
        payload: {
          v: 1,
          iss: `t3-env:${environmentId}`,
          sub: environmentId,
          aud: RELAY_TOKEN_AUDIENCE,
          role: kind,
          environmentId,
          iat: issuedAt,
          exp: issuedAt + ttlSeconds,
        },
      });
    });
  return { jwk: input.jwk, issue };
}
