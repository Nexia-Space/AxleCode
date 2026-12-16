import {
  FrameType,
  decodeFrame,
  decodeJsonPayload,
  decodeText,
  encodeFrame,
  encodeJsonFrame,
} from "./protocol.js";

const OPEN_TIMEOUT_MS = 30_000;
const DAEMON_TAG = "daemon";
const RELAY_KEY_PATH = "/__relay/key";
const RELAY_KEY_STORAGE_KEY = "relayJwkX";
const JWK_X_PATTERN = /^[A-Za-z0-9_-]{40,100}$/;
const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "host",
]);

function upgradeResponse(request, client) {
  const protocols = request.headers.get("sec-websocket-protocol");
  if (protocols === null) return new Response(null, { status: 101, webSocket: client });
  return new Response(null, {
    status: 101,
    webSocket: client,
    headers: { "sec-websocket-protocol": protocols.split(",")[0].trim() },
  });
}

function relayHeaders(headers) {
  return [...headers].filter(([name]) => !HOP_BY_HOP.has(name) && !name.startsWith("x-relay-"));
}

function responseHeaders(headers) {
  const result = new Headers();
  for (const [name, value] of headers) {
    if (HOP_BY_HOP.has(name) || name === "content-length" || name === "content-encoding") continue;
    result.append(name, value);
  }
  return result;
}

export class RelaySession {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this.pending = new Map();
    this.channelCounter = Math.floor(Math.random() * 0xffff0000);
  }

  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === RELAY_KEY_PATH) return this.keyPin(request, url);
    const role = request.headers.get("x-relay-role");
    if (role === "daemon") return this.acceptDaemon(request);
    if (role === "client") {
      const upgrade = (request.headers.get("upgrade") ?? "").toLowerCase();
      if (upgrade === "websocket") return this.acceptClientSocket(request);
      return this.proxyHttp(request);
    }
    return new Response("relay: unknown connection role\n", { status: 403 });
  }

  async keyPin(request, url) {
    const candidate = request.headers.get("x-relay-key-x") ?? "";
    if (!JWK_X_PATTERN.test(candidate)) {
      return Response.json({ error: "invalid_key" }, { status: 400 });
    }
    const allowCreate = url.searchParams.get("create") === "1";
    const pinned = await this.ctx.storage.transaction(async (txn) => {
      const existing = await txn.get(RELAY_KEY_STORAGE_KEY);
      if (typeof existing === "string" && existing.length > 0) return existing;
      if (!allowCreate) return null;
      await txn.put(RELAY_KEY_STORAGE_KEY, candidate);
      return candidate;
    });
    return Response.json({ x: pinned });
  }

  acceptDaemon(request) {
    if ((request.headers.get("upgrade") ?? "").toLowerCase() !== "websocket") {
      return new Response("relay: daemon connection must upgrade to websocket\n", { status: 426 });
    }
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    this.ctx.acceptWebSocket(server, [DAEMON_TAG]);
    server.serializeAttachment({ role: "daemon" });
    for (const existing of this.ctx.getWebSockets(DAEMON_TAG)) {
      if (existing !== server) existing.close(1012, "replaced by a newer daemon connection");
    }
    return upgradeResponse(request, client);
  }

  acceptClientSocket(request) {
    const daemon = this.daemonSocket();
    if (!daemon) {
      return new Response("relay: environment offline\n", { status: 503 });
    }
    const path = request.headers.get("x-relay-path") ?? "/ws";
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    const channel = this.allocateChannel();
    this.ctx.acceptWebSocket(server, [`client:${channel}`]);
    server.serializeAttachment({ role: "client", channel, path });
    daemon.send(
      encodeJsonFrame(FrameType.wsOpen, channel, {
        path,
        headers: relayHeaders(request.headers),
      }),
    );
    return upgradeResponse(request, client);
  }

  async proxyHttp(request) {
    const daemon = this.daemonSocket();
    if (!daemon) return new Response("relay: environment offline\n", { status: 503 });

    const channel = this.allocateChannel();
    const pending = this.createPending(channel, daemon);
    daemon.send(
      encodeJsonFrame(FrameType.openRequest, channel, {
        method: request.method,
        path: request.headers.get("x-relay-path") ?? "/",
        headers: relayHeaders(request.headers),
      }),
    );

    if (request.body) {
      this.ctx.waitUntil(this.pumpRequestBody(request.body, daemon, channel));
    } else {
      daemon.send(encodeFrame(FrameType.end, channel));
    }

    let opened;
    try {
      opened = await pending.opened;
    } catch {
      return new Response("relay: environment did not answer\n", { status: 504 });
    }

    return new Response(pending.readable, {
      status: opened.status,
      statusText: opened.statusText,
      headers: responseHeaders(opened.headers),
    });
  }

  async pumpRequestBody(body, daemon, channel) {
    const reader = body.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value && value.byteLength > 0) {
          daemon.send(encodeFrame(FrameType.data, channel, value));
        }
      }
      daemon.send(encodeFrame(FrameType.end, channel));
    } catch {
      daemon.send(encodeJsonFrame(FrameType.close, channel, { reason: "request_body_failed" }));
    }
  }

  createPending(channel, daemon) {
    const session = this;
    let controller = null;
    let opened = false;
    let finished = false;
    let resolveOpened;
    let rejectOpened;
    const openedPromise = new Promise((resolve, reject) => {
      resolveOpened = resolve;
      rejectOpened = reject;
    });
    const timeout = setTimeout(() => {
      if (opened || finished) return;
      daemon.send(encodeJsonFrame(FrameType.close, channel, { reason: "open_timeout" }));
      pending.fail("relay open timed out");
    }, OPEN_TIMEOUT_MS);

    const readable = new ReadableStream({
      start: (streamController) => {
        controller = streamController;
      },
      cancel: () => {
        session.pending.delete(channel);
        daemon.send(encodeJsonFrame(FrameType.close, channel, { reason: "client_cancelled" }));
      },
    });

    const pending = {
      readable,
      opened: openedPromise,
      open(response) {
        if (opened || finished) return;
        opened = true;
        clearTimeout(timeout);
        resolveOpened(response);
      },
      push(chunk) {
        if (!opened || finished || !controller) return;
        controller.enqueue(chunk);
      },
      finish() {
        if (finished) return;
        finished = true;
        clearTimeout(timeout);
        session.pending.delete(channel);
        if (!opened) rejectOpened(new Error("environment ended the channel"));
        if (controller) {
          try {
            controller.close();
          } catch {}
        }
      },
      fail(reason) {
        if (finished) return;
        finished = true;
        clearTimeout(timeout);
        session.pending.delete(channel);
        if (!opened) rejectOpened(new Error(reason));
        if (controller) {
          try {
            controller.error(new Error(reason));
          } catch {}
        }
      },
    };
    this.pending.set(channel, pending);
    return pending;
  }

  webSocketMessage(ws, message) {
    const attachment = ws.deserializeAttachment() ?? {};
    if (attachment.role === "daemon") {
      this.handleDaemonMessage(this.bytes(message));
      return;
    }
    if (attachment.role === "client") {
      const daemon = this.daemonSocket();
      if (!daemon) return;
      if (typeof message === "string") {
        daemon.send(encodeFrame(FrameType.text, attachment.channel, new TextEncoder().encode(message)));
      } else {
        daemon.send(encodeFrame(FrameType.data, attachment.channel, this.bytes(message)));
      }
    }
  }

  bytes(message) {
    if (message instanceof ArrayBuffer) return new Uint8Array(message);
    return message;
  }

  handleDaemonMessage(bytes) {
    let frame;
    try {
      frame = decodeFrame(bytes);
    } catch {
      return;
    }
    switch (frame.type) {
      case FrameType.openResponse: {
        const pending = this.pending.get(frame.channel);
        if (!pending) return;
        pending.open(decodeJsonPayload(frame));
        return;
      }
      case FrameType.data: {
        const pending = this.pending.get(frame.channel);
        if (pending) {
          pending.push(frame.payload.slice());
          return;
        }
        this.clientSocket(frame.channel)?.send(frame.payload.slice());
        return;
      }
      case FrameType.text: {
        this.clientSocket(frame.channel)?.send(decodeText(frame));
        return;
      }
      case FrameType.end: {
        this.pending.get(frame.channel)?.finish();
        return;
      }
      case FrameType.close: {
        const pending = this.pending.get(frame.channel);
        if (pending) {
          pending.fail("environment closed the channel");
          return;
        }
        const client = this.clientSocket(frame.channel);
        if (client) client.close(1011, "environment closed the channel");
        return;
      }
      case FrameType.wsOpenError: {
        const client = this.clientSocket(frame.channel);
        if (client) {
          const details = decodeJsonPayload(frame);
          client.close(1011, String(details.message ?? "environment could not open the socket").slice(0, 120));
        }
        return;
      }
      case FrameType.ping: {
        this.daemonSocket()?.send(encodeFrame(FrameType.pong, 0));
        return;
      }
      default:
        return;
    }
  }

  webSocketClose(ws, code, reason) {
    const attachment = ws.deserializeAttachment() ?? {};
    if (attachment.role === "daemon") {
      for (const pending of this.pending.values()) pending.fail("environment went offline");
      this.pending.clear();
      for (const client of this.ctx.getWebSockets("client")) {
        client.close(1012, "environment went offline");
      }
      return;
    }
    if (attachment.role === "client") {
      this.daemonSocket()?.send(
        encodeJsonFrame(FrameType.close, attachment.channel, {
          reason: reason || `client closed with ${code}`,
        }),
      );
    }
  }

  webSocketError(ws, error) {
    this.webSocketClose(ws, 1011, error instanceof Error ? error.message : "socket error");
  }

  daemonSocket() {
    return this.ctx.getWebSockets(DAEMON_TAG)[0] ?? null;
  }

  clientSocket(channel) {
    return this.ctx.getWebSockets(`client:${channel}`)[0] ?? null;
  }

  allocateChannel() {
    for (;;) {
      this.channelCounter = (this.channelCounter + 1) >>> 0;
      if (this.channelCounter === 0) continue;
      if (this.clientSocket(this.channelCounter) === null) return this.channelCounter;
    }
  }
}
