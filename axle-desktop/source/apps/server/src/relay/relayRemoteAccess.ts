import * as Effect from "effect/Effect";
import * as DateTime from "effect/DateTime";
import type { RelayJwtError } from "@axle/shared/relayJwt";

export interface RelayPairingInfo {
  readonly url: string;
  readonly environmentId: string;
  readonly token: string;
  readonly expiresAt: DateTime.Utc;
}

export interface ActiveRelay {
  readonly relayUrl: string;
  readonly environmentId: string;
  readonly issueClientToken: (ttlSeconds: number) => Effect.Effect<string, RelayJwtError>;
}

let active: ActiveRelay | null = null;

export function setActiveRelay(relay: ActiveRelay): void {
  active = relay;
}

export function clearActiveRelay(relayUrl: string, environmentId: string): void {
  if (active?.relayUrl === relayUrl && active.environmentId === environmentId) active = null;
}

export function environmentRelayUrl(relayUrl: string, environmentId: string): string {
  return `${relayUrl.replace(/\/+$/u, "")}/v1/relay/e/${encodeURIComponent(environmentId)}`;
}

export function getRelayPairingInfo(ttlSeconds = 3_600): Effect.Effect<RelayPairingInfo | null> {
  const relay = active;
  if (!relay) return Effect.succeed(null);
  return Effect.gen(function* () {
    const now = yield* DateTime.now;
    const token = yield* relay.issueClientToken(ttlSeconds);
    return {
      url: environmentRelayUrl(relay.relayUrl, relay.environmentId),
      environmentId: relay.environmentId,
      token,
      expiresAt: DateTime.add(now, { seconds: ttlSeconds }),
    };
  }).pipe(Effect.orElseSucceed(() => null));
}
