import assert from "node:assert/strict";
import test from "node:test";

import {
  FrameType,
  decodeFrame,
  decodeJsonPayload,
  encodeFrame,
  encodeJsonFrame,
} from "./protocol.js";
import { RelaySession } from "./session.js";

function fakeSocket() {
  let attachment = null;
  return {
    sent: [],
    closed: null,
    send(data) {
      this.sent.push(data);
    },
    close(code, reason) {
      this.closed = { code, reason };
    },
    serializeAttachment(value) {
      attachment = value;
    },
    deserializeAttachment() {
      return attachment;
    },
  };
}

function fakeContext() {
  const sockets = new Map();
  const background = [];
  return {
    background,
    getWebSockets(tag) {
      return [...sockets]
        .filter(([, tags]) => tag === undefined || tags.includes(tag))
        .map(([socket]) => socket);
    },
    acceptWebSocket(socket, tags = []) {
      sockets.set(socket, tags);
    },
    waitUntil(promise) {
      background.push(promise);
    },
    connectDaemon() {
      const socket = fakeSocket();
      this.acceptWebSocket(socket, ["daemon"]);
      socket.serializeAttachment({ role: "daemon" });
      return socket;
    },
  };
}

function makeSession() {
  const ctx = fakeContext();
  return { session: new RelaySession(ctx, {}), ctx };
}

function httpRequest(path = "/v1/health") {
  return new Request(`https://relay.example/v1/relay/e/env_1${path}`, {
    method: "GET",
    headers: { "x-relay-path": path, "x-relay-token": "unused" },
  });
}

function lastOpen(socket) {
  return decodeJsonPayload(decodeFrame(socket.sent.at(-1)));
}

test("answers 503 when no environment is connected", async () => {
  const { session } = makeSession();
  const response = await session.proxyHttp(httpRequest());
  assert.equal(response.status, 503);
});

test("streams a proxied response from the daemon", async () => {
  const { session, ctx } = makeSession();
  const daemon = ctx.connectDaemon();

  const responsePromise = session.proxyHttp(httpRequest("/v1/health"));
  const open = decodeFrame(daemon.sent[0]);
  assert.equal(open.type, FrameType.openRequest);
  assert.equal(decodeJsonPayload(open).path, "/v1/health");

  session.webSocketMessage(
    daemon,
    encodeJsonFrame(FrameType.openResponse, open.channel, {
      status: 200,
      statusText: "OK",
      headers: [["content-type", "text/plain"]],
    }),
  );
  session.webSocketMessage(
    daemon,
    encodeFrame(FrameType.data, open.channel, new TextEncoder().encode("hello ")),
  );
  session.webSocketMessage(
    daemon,
    encodeFrame(FrameType.data, open.channel, new TextEncoder().encode("world")),
  );
  session.webSocketMessage(daemon, encodeFrame(FrameType.end, open.channel));

  const response = await responsePromise;
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "text/plain");
  assert.equal(await response.text(), "hello world");
});

test("returns 504 when the environment drops before responding", async () => {
  const { session, ctx } = makeSession();
  const daemon = ctx.connectDaemon();

  const responsePromise = session.proxyHttp(httpRequest());
  const open = decodeFrame(daemon.sent[0]);
  session.webSocketClose(daemon, 1006, "gone");

  const response = await responsePromise;
  assert.equal(response.status, 504);
  assert.equal(decodeFrame(daemon.sent[0]).channel, open.channel);
});

test("forwards client websocket messages to the daemon", () => {
  const { session, ctx } = makeSession();
  const daemon = ctx.connectDaemon();
  const client = fakeSocket();
  client.serializeAttachment({ role: "client", channel: 42, path: "/ws" });
  ctx.acceptWebSocket(client, ["client:42"]);

  session.webSocketMessage(client, "hello");
  const frame = decodeFrame(daemon.sent.at(-1));
  assert.equal(frame.type, FrameType.text);
  assert.equal(frame.channel, 42);
  assert.equal(new TextDecoder().decode(frame.payload), "hello");

  session.webSocketMessage(client, new Uint8Array([9, 8]).buffer);
  const binary = decodeFrame(daemon.sent.at(-1));
  assert.equal(binary.type, FrameType.data);
  assert.deepEqual([...binary.payload], [9, 8]);
});

test("relays daemon frames back to the matching client socket", () => {
  const { session, ctx } = makeSession();
  const daemon = ctx.connectDaemon();
  const client = fakeSocket();
  client.serializeAttachment({ role: "client", channel: 7, path: "/ws" });
  ctx.acceptWebSocket(client, ["client:7"]);

  session.webSocketMessage(
    daemon,
    encodeFrame(FrameType.data, 7, new Uint8Array([1, 2, 3])),
  );
  assert.deepEqual([...client.sent.at(-1)], [1, 2, 3]);

  session.webSocketMessage(daemon, encodeFrame(FrameType.text, 7, new TextEncoder().encode("events")));
  assert.equal(client.sent.at(-1), "events");
});

test("closes the daemon socket being replaced", () => {
  const { session, ctx } = makeSession();
  const daemon = ctx.connectDaemon();
  const RealResponse = globalThis.Response;
  const RealPair = globalThis.WebSocketPair;
  globalThis.WebSocketPair = class {
    constructor() {
      this[0] = fakeSocket();
      this[1] = fakeSocket();
    }
  };
  globalThis.Response = class extends RealResponse {
    constructor(body, init) {
      super(body, init?.webSocket ? { ...init, status: 200 } : init);
      this.webSocket = init?.webSocket ?? null;
    }
  };
  try {
    session.acceptDaemon(new Request("https://relay.example/v1/relay/daemon", { headers: { upgrade: "websocket" } }));
  } finally {
    globalThis.Response = RealResponse;
    globalThis.WebSocketPair = RealPair;
  }
  assert.equal(daemon.closed?.code, 1012);
});
