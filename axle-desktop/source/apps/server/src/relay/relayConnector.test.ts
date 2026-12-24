// @effect-diagnostics globalTimers:off
import { describe, expect, it } from "vite-plus/test";

import {
  startRelayConnector,
  type RelaySocketEvent,
  type RelaySocketLike,
} from "./relayConnector.ts";
import {
  RelayFrameType,
  decodeRelayFrame,
  decodeRelayJson,
  encodeRelayFrame,
  encodeRelayJsonFrame,
  type RelayFrame,
} from "./relayProtocol.ts";

type Listener = (event: RelaySocketEvent) => void;

class FakeSocket implements RelaySocketLike {
  readyState = 0;
  url: string | undefined;
  binaryType = "arraybuffer";
  readonly sent: Uint8Array[] = [];
  readonly listeners = new Map<string, Listener[]>();
  closeCode: number | undefined;

  send(data: string | Uint8Array): void {
    this.sent.push(typeof data === "string" ? new TextEncoder().encode(data) : data);
  }

  close(code?: number): void {
    this.closeCode = code;
    this.readyState = 3;
  }

  addEventListener(type: string, listener: Listener): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }

  emit(type: string, event: RelaySocketEvent = {}): void {
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }

  open(): void {
    this.readyState = 1;
    this.emit("open");
  }

  frames(): RelayFrame[] {
    return this.sent.map((frame) => decodeRelayFrame(frame));
  }
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

function harness() {
  const relay = new FakeSocket();
  const local: FakeSocket[] = [];
  const requests: { url: string; init: RequestInit }[] = [];
  const connector = startRelayConnector({
    relayUrl: "https://relay.example",
    token: "token-1",
    localOrigin: "http://127.0.0.1:3773",
    createRelaySocket: (url, protocols) => {
      expect(url).toBe("wss://relay.example/v1/relay/daemon");
      expect(protocols).toEqual(["relay-token.token-1"]);
      return relay;
    },
    createLocalSocket: (url) => {
      const socket = new FakeSocket();
      socket.url = url;
      local.push(socket);
      return socket;
    },
    fetch: async (url, init) => {
      requests.push({ url, init });
      return new Response("hello", { status: 200, headers: { "content-type": "text/plain" } });
    },
    log: () => {},
    reconnect: { initialMs: 5, maxMs: 10 },
  });
  return { relay, local, requests, connector };
}

describe("startRelayConnector", () => {
  it("bridges an http request to the local server", async () => {
    const { relay, requests, connector } = harness();
    relay.open();
    relay.emit("message", {
      data: encodeRelayJsonFrame(RelayFrameType.openRequest, 5, {
        method: "GET",
        path: "/v1/health?probe=1",
        headers: [
          ["authorization", "Bearer session"],
          ["x-relay-token", "relay-token"],
          ["accept", "application/json"],
        ],
      }),
    });
    await tick();

    expect(requests[0]?.url).toBe("http://127.0.0.1:3773/v1/health?probe=1");
    const headers = requests[0]?.init.headers as Headers;
    expect(headers.get("authorization")).toBe("Bearer session");
    expect(headers.get("x-relay-token")).toBeNull();

    const frames = relay.frames();
    const opened = frames.find((frame) => frame.type === RelayFrameType.openResponse);
    expect(decodeRelayJson(opened!)).toMatchObject({ status: 200 });
    expect(
      frames
        .filter((frame) => frame.type === RelayFrameType.data)
        .map((frame) => new TextDecoder().decode(frame.payload))
        .join(""),
    ).toBe("hello");
    expect(frames.at(-1)?.type).toBe(RelayFrameType.end);
    connector.stop();
  });

  it("bridges a websocket channel to the local server", async () => {
    const { relay, local, connector } = harness();
    relay.open();
    relay.emit("message", {
      data: encodeRelayJsonFrame(RelayFrameType.wsOpen, 9, { path: "/ws", headers: [] }),
    });
    await tick();
    expect(local[0]?.url).toBe("ws://127.0.0.1:3773/ws");

    local[0]!.open();
    expect(relay.frames().at(-1)?.type).toBe(RelayFrameType.wsOpenOk);

    local[0]!.emit("message", { data: "event" });
    const text = relay.frames().at(-1)!;
    expect(text.type).toBe(RelayFrameType.text);
    expect(new TextDecoder().decode(text.payload)).toBe("event");

    relay.emit("message", { data: encodeRelayFrame(RelayFrameType.data, 9, new Uint8Array([7])) });
    expect(local[0]!.sent.at(-1)).toEqual(new Uint8Array([7]));
    connector.stop();
  });

  it("aborts a local request when the relay closes the channel", async () => {
    const { relay, requests, connector } = harness();
    relay.open();
    relay.emit("message", {
      data: encodeRelayJsonFrame(RelayFrameType.openRequest, 11, {
        method: "GET",
        path: "/slow",
        headers: [],
      }),
    });
    await tick();
    relay.emit("message", {
      data: encodeRelayJsonFrame(RelayFrameType.close, 11, { reason: "gone" }),
    });
    expect((requests[0]?.init.signal as AbortSignal).aborted).toBe(true);
    connector.stop();
  });

  it("stops without reconnecting", async () => {
    const { relay, connector } = harness();
    relay.open();
    connector.stop();
    expect(connector.isConnected()).toBe(false);
    expect(relay.closeCode).toBe(1000);
  });

  it("gives way to another server for the same computer only when asked to", async () => {
    const connect = (yieldWhenReplaced: boolean) => {
      const sockets: FakeSocket[] = [];
      const connector = startRelayConnector({
        relayUrl: "https://relay.example",
        token: "token-1",
        localOrigin: "http://127.0.0.1:3773",
        createRelaySocket: () => {
          const socket = new FakeSocket();
          sockets.push(socket);
          return socket;
        },
        log: () => undefined,
        reconnect: { initialMs: 1, maxMs: 1 },
        yieldWhenReplaced,
      });
      return { sockets, connector };
    };
    const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
    const replaced = { code: 1012, reason: "replaced by a newer daemon connection" };

    const app = connect(true);
    app.sockets[0]!.open();
    app.sockets[0]!.emit("close", { code: 1006, reason: "" });
    await settle();
    expect(app.sockets).toHaveLength(2);
    app.sockets[1]!.open();
    app.sockets[1]!.emit("close", replaced);
    await settle();
    expect(app.sockets).toHaveLength(2);

    const daemon = connect(false);
    daemon.sockets[0]!.open();
    daemon.sockets[0]!.emit("close", replaced);
    await settle();
    expect(daemon.sockets).toHaveLength(2);
    daemon.connector.stop();
  });
});
