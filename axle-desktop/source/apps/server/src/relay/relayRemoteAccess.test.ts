import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { clearActiveRelay, getRelayPairingInfo, setActiveRelay } from "./relayRemoteAccess.ts";

it.effect("issues relay tokens for the requested lifetime only while a relay is active", () =>
  Effect.gen(function* () {
    expect(yield* getRelayPairingInfo(60)).toBeNull();
    setActiveRelay({
      relayUrl: "https://relay.example.test/",
      environmentId: "env-1",
      issueClientToken: (ttlSeconds) => Effect.succeed(`ttl-${ttlSeconds}`),
    });
    const info = yield* getRelayPairingInfo(2_592_000);
    clearActiveRelay("https://relay.example.test/", "env-1");
    expect(info?.token).toBe("ttl-2592000");
    expect(info?.url).toBe("https://relay.example.test/v1/relay/e/env-1");
    expect(yield* getRelayPairingInfo(60)).toBeNull();
  }),
);
