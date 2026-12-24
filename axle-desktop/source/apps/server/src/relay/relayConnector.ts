// @effect-diagnostics globalFetch:off globalRandom:off globalTimers:off
import {
  RELAY_HOP_BY_HOP_HEADERS,
  RelayFrameType,
  decodeRelayFrame,
  decodeRelayJson,
  decodeRelayText,
  encodeRelayFrame,
  encodeRelayJsonFrame,
} from "./relayProtocol.ts";

const OPEN_STATE = 1;
const HEARTBEAT_INTERVAL_MS = 30_000;
// Sent by the relay to the older of two connections for one computer.
const RELAY_REPLACED_CODE = 1012;
const RELAY_REPLACED_REASON = "replaced by a newer daemon connection";

export interface RelaySocketEvent {
  readonly data?: unknown;
  readonly code?: number;
  readonly reason?: string;
}

export interface RelaySocketLike {
  readonly readyState: number;
  binaryType?: string;
  send(data: string | Uint8Array): void;
  close(code?: number, reason?: string): void;
  addEventListener(
    type: "open" | "message" | "close" | "error",
    listener: (event: RelaySocketEvent) => void,
  ): void;
}

export interface RelayConnectorOptions {
  readonly relayUrl: string;
  readonly token: string;
  readonly localOrigin: string;
  readonly createRelaySocket?: (url: string, protocols: string[]) => RelaySocketLike;
  readonly createLocalSocket?: (url: string) => RelaySocketLike;
  readonly fetch?: (input: string, init: RequestInit) => Promise<Response>;
  readonly log?: (
    level: "info" | "warn" | "error",
    message: string,
    fields?: Record<string, unknown>,
  ) => void;
  /**
   * Stop for good once another server connects for the same computer, instead
   * of reconnecting and replacing it in turn.
   */
  readonly yieldWhenReplaced?: boolean;
  readonly reconnect?: { readonly initialMs?: number; readonly maxMs?: number };
}

export interface RelayConnectorHandle {
  readonly stop: () => void;
  readonly isConnected: () => boolean;
}

interface ChannelBase {
  readonly id: number;
  readonly path: string;
  readonly headers: ReadonlyArray<readonly [string, string]>;
}

interface HttpChannel extends ChannelBase {
  readonly kind: "http";
  readonly method: string;
  readonly abort: AbortController;
  body: ReadableStreamDefaultController<Uint8Array> | null;
  bodyClosed: boolean;
}

interface WsChannel extends ChannelBase {
  readonly kind: "ws";
  socket: RelaySocketLike | null;
  opened: boolean;
}

type Channel = HttpChannel | WsChannel;

interface OpenRequestPayload {
  readonly method?: unknown;
  readonly path?: unknown;
  readonly headers?: unknown;
}

function defaultLog(
  level: "info" | "warn" | "error",
  message: string,
  fields?: Record<string, unknown>,
): void {
  const line = `[relay] ${message}`;
  if (fields && Object.keys(fields).length > 0) {
    console[level](line, fields);
    return;
  }
  console[level](line);
}

function daemonSocketUrl(relayUrl: string): string {
  const url = new URL("/v1/relay/daemon", relayUrl);
  url.protocol =
    url.protocol === "http:" ? "ws:" : url.protocol === "https:" ? "wss:" : url.protocol;
  return url.toString();
}

function localWebSocketUrl(localOrigin: string, path: string): string {
  const url = new URL(path, localOrigin);
  url.protocol = url.protocol === "http:" ? "ws:" : "wss:";
  return url.toString();
}

function forwardHeaders(headers: ReadonlyArray<readonly [string, string]>): Headers {
  const result = new Headers();
  for (const [name, value] of headers) {
    const lower = name.toLowerCase();
    if (RELAY_HOP_BY_HOP_HEADERS.has(lower) || lower.startsWith("x-relay-")) continue;
    result.append(name, value);
  }
  return result;
}

function headerPairs(payload: OpenRequestPayload): ReadonlyArray<readonly [string, string]> {
  if (!Array.isArray(payload.headers)) return [];
  return payload.headers.flatMap((entry) =>
    Array.isArray(entry) && typeof entry[0] === "string" && typeof entry[1] === "string"
      ? [[entry[0], entry[1]] as const]
      : [],
  );
}

export function startRelayConnector(options: RelayConnectorOptions): RelayConnectorHandle {
  const log = options.log ?? defaultLog;
  const fetcher = options.fetch ?? ((input, init) => fetch(input, init));
  const createRelaySocket =
    options.createRelaySocket ??
    ((url: string, protocols: string[]) =>
      new WebSocket(url, protocols) as unknown as RelaySocketLike);
  const createLocalSocket =
    options.createLocalSocket ??
    ((url: string) => new WebSocket(url) as unknown as RelaySocketLike);
  const initialMs = options.reconnect?.initialMs ?? 1_000;
  const maxMs = options.reconnect?.maxMs ?? 30_000;

  const channels = new Map<number, Channel>();
  let socket: RelaySocketLike | null = null;
  let stopped = false;
  let connected = false;
  let backoff = initialMs;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let heartbeat: ReturnType<typeof setInterval> | null = null;

  const send = (frame: Uint8Array) => {
    if (socket && socket.readyState === OPEN_STATE) socket.send(frame);
  };

  const stopHeartbeat = () => {
    if (heartbeat) clearInterval(heartbeat);
    heartbeat = null;
  };

  const closeChannel = (channel: Channel) => {
    if (channel.kind === "http") {
      channel.abort.abort();
      if (channel.body && !channel.bodyClosed) {
        channel.bodyClosed = true;
        try {
          channel.body.close();
        } catch {}
      }
      return;
    }
    channel.socket?.close(1000, "relay closed the channel");
  };

  const handleHttpOpen = (channel: HttpChannel) => {
    void (async () => {
      const hasBody = channel.method !== "GET" && channel.method !== "HEAD";
      const body = hasBody
        ? new ReadableStream<Uint8Array>({
            start: (controller) => {
              channel.body = controller;
            },
          })
        : undefined;
      try {
        const response = await fetcher(new URL(channel.path, options.localOrigin).toString(), {
          method: channel.method,
          headers: forwardHeaders(channel.headers),
          signal: channel.abort.signal,
          ...(body ? { body, duplex: "half" } : {}),
        } as RequestInit);
        if (!channels.has(channel.id)) return;
        send(
          encodeRelayJsonFrame(RelayFrameType.openResponse, channel.id, {
            status: response.status,
            statusText: response.statusText,
            headers: [...response.headers],
          }),
        );
        if (response.body) {
          const reader = response.body.getReader();
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            if (value) send(encodeRelayFrame(RelayFrameType.data, channel.id, value));
          }
        }
        send(encodeRelayFrame(RelayFrameType.end, channel.id));
      } catch (error) {
        if (channel.abort.signal.aborted) return;
        send(
          encodeRelayJsonFrame(RelayFrameType.close, channel.id, {
            reason: error instanceof Error ? error.message : "local request failed",
          }),
        );
      }
    })();
  };

  const handleWsOpen = (channel: WsChannel) => {
    let local: RelaySocketLike;
    try {
      local = createLocalSocket(localWebSocketUrl(options.localOrigin, channel.path));
    } catch (error) {
      send(
        encodeRelayJsonFrame(RelayFrameType.wsOpenError, channel.id, {
          message: error instanceof Error ? error.message : "could not open the local socket",
        }),
      );
      return;
    }
    channel.socket = local;
    local.binaryType = "arraybuffer";
    local.addEventListener("open", () => {
      channel.opened = true;
      send(encodeRelayFrame(RelayFrameType.wsOpenOk, channel.id));
    });
    local.addEventListener("message", (event) => {
      const data = event.data;
      if (typeof data === "string") {
        send(encodeRelayFrame(RelayFrameType.text, channel.id, new TextEncoder().encode(data)));
        return;
      }
      if (data instanceof ArrayBuffer) {
        send(encodeRelayFrame(RelayFrameType.data, channel.id, new Uint8Array(data)));
        return;
      }
      if (ArrayBuffer.isView(data)) {
        send(
          encodeRelayFrame(
            RelayFrameType.data,
            channel.id,
            new Uint8Array(data.buffer, data.byteOffset, data.byteLength),
          ),
        );
      }
    });
    local.addEventListener("close", (event) => {
      if (!channels.has(channel.id)) return;
      channels.delete(channel.id);
      send(
        encodeRelayJsonFrame(RelayFrameType.close, channel.id, {
          reason: event.reason ?? "local socket closed",
        }),
      );
    });
    local.addEventListener("error", () => {
      if (channel.opened) return;
      send(
        encodeRelayJsonFrame(RelayFrameType.wsOpenError, channel.id, {
          message: "local websocket failed to open",
        }),
      );
    });
  };

  const openChannel = (id: number, kind: "http" | "ws", payload: OpenRequestPayload) => {
    if (typeof payload.path !== "string" || payload.path.length === 0) return;
    if (kind === "ws") {
      const channel: WsChannel = {
        kind: "ws",
        id,
        path: payload.path,
        headers: headerPairs(payload),
        socket: null,
        opened: false,
      };
      channels.set(id, channel);
      handleWsOpen(channel);
      return;
    }
    const channel: HttpChannel = {
      kind: "http",
      id,
      method: typeof payload.method === "string" ? payload.method : "GET",
      path: payload.path,
      headers: headerPairs(payload),
      abort: new AbortController(),
      body: null,
      bodyClosed: false,
    };
    channels.set(id, channel);
    handleHttpOpen(channel);
  };

  const handleMessage = (value: unknown) => {
    let frame;
    try {
      frame = decodeRelayFrame(
        value instanceof ArrayBuffer
          ? value
          : ArrayBuffer.isView(value)
            ? new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
            : (value as Uint8Array),
      );
    } catch {
      return;
    }
    const channel = channels.get(frame.channel);
    switch (frame.type) {
      case RelayFrameType.openRequest:
        openChannel(frame.channel, "http", decodeRelayJson(frame) as OpenRequestPayload);
        return;
      case RelayFrameType.wsOpen:
        openChannel(frame.channel, "ws", decodeRelayJson(frame) as OpenRequestPayload);
        return;
      case RelayFrameType.data:
        if (!channel) return;
        if (channel.kind === "http") {
          if (channel.body && !channel.bodyClosed) channel.body.enqueue(frame.payload.slice());
        } else {
          channel.socket?.send(frame.payload.slice());
        }
        return;
      case RelayFrameType.text:
        if (channel?.kind === "ws") channel.socket?.send(decodeRelayText(frame));
        return;
      case RelayFrameType.end:
        if (channel?.kind === "http" && channel.body && !channel.bodyClosed) {
          channel.bodyClosed = true;
          channel.body.close();
        }
        return;
      case RelayFrameType.close: {
        const closing = channels.get(frame.channel);
        if (!closing) return;
        channels.delete(frame.channel);
        closeChannel(closing);
        return;
      }
      case RelayFrameType.ping:
        send(encodeRelayFrame(RelayFrameType.pong, 0));
        return;
      default:
        return;
    }
  };

  const dropChannels = () => {
    for (const channel of channels.values()) closeChannel(channel);
    channels.clear();
  };

  const scheduleReconnect = () => {
    if (stopped) return;
    const delay = Math.round(backoff * (0.75 + Math.random() * 0.5));
    log("warn", "disconnected, reconnecting", { delayMs: delay });
    reconnectTimer = setTimeout(connect, delay);
    backoff = Math.min(maxMs, backoff * 2);
  };

  function connect(): void {
    if (stopped) return;
    reconnectTimer = null;
    let next: RelaySocketLike;
    try {
      next = createRelaySocket(daemonSocketUrl(options.relayUrl), [`relay-token.${options.token}`]);
    } catch (error) {
      log("error", "could not create relay socket", {
        reason: error instanceof Error ? error.message : String(error),
      });
      scheduleReconnect();
      return;
    }
    socket = next;
    next.binaryType = "arraybuffer";
    next.addEventListener("open", () => {
      connected = true;
      backoff = initialMs;
      log("info", "connected");
      stopHeartbeat();
      heartbeat = setInterval(
        () => send(encodeRelayFrame(RelayFrameType.ping, 0)),
        HEARTBEAT_INTERVAL_MS,
      );
    });
    next.addEventListener("message", (event) => {
      handleMessage(event.data);
    });
    next.addEventListener("close", (event) => {
      const wasConnected = connected;
      connected = false;
      stopHeartbeat();
      dropChannels();
      if (socket === next) socket = null;
      if (wasConnected) log("warn", "relay connection closed", { code: event.code });
      if (
        options.yieldWhenReplaced === true &&
        event.code === RELAY_REPLACED_CODE &&
        event.reason === RELAY_REPLACED_REASON
      ) {
        stopped = true;
        log("info", "another Axle server on this computer is handling the relay");
        return;
      }
      scheduleReconnect();
    });
    next.addEventListener("error", () => {
      log("warn", "relay socket error");
    });
  }

  connect();

  return {
    stop: () => {
      stopped = true;
      stopHeartbeat();
      if (reconnectTimer) clearTimeout(reconnectTimer);
      reconnectTimer = null;
      dropChannels();
      socket?.close(1000, "connector stopped");
      socket = null;
      connected = false;
    },
    isConnected: () => connected,
  };
}
