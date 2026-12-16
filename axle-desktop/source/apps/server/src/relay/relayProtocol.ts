export const RelayFrameType = {
  openRequest: 1,
  openResponse: 2,
  data: 3,
  end: 4,
  close: 5,
  wsOpen: 6,
  wsOpenOk: 7,
  wsOpenError: 8,
  ping: 9,
  pong: 10,
  text: 11,
} as const;

export type RelayFrameTypeValue = (typeof RelayFrameType)[keyof typeof RelayFrameType];

export const RELAY_FRAME_HEADER_BYTES = 5;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export interface RelayFrame {
  readonly type: number;
  readonly channel: number;
  readonly payload: Uint8Array;
}

export function encodeRelayFrame(
  type: number,
  channel: number,
  payload: Uint8Array = new Uint8Array(0),
): Uint8Array {
  const frame = new Uint8Array(RELAY_FRAME_HEADER_BYTES + payload.byteLength);
  frame[0] = type;
  new DataView(frame.buffer).setUint32(1, channel >>> 0);
  frame.set(payload, RELAY_FRAME_HEADER_BYTES);
  return frame;
}

export function encodeRelayJsonFrame(type: number, channel: number, value: unknown): Uint8Array {
  return encodeRelayFrame(type, channel, encoder.encode(JSON.stringify(value)));
}

export function decodeRelayFrame(value: ArrayBuffer | Uint8Array): RelayFrame {
  const bytes = value instanceof Uint8Array ? value : new Uint8Array(value);
  if (bytes.byteLength < RELAY_FRAME_HEADER_BYTES) {
    throw new RangeError(`Relay frame needs ${RELAY_FRAME_HEADER_BYTES} bytes`);
  }
  return {
    type: bytes[0]!,
    channel: new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(1),
    payload: bytes.subarray(RELAY_FRAME_HEADER_BYTES),
  };
}

export function decodeRelayJson(frame: RelayFrame): unknown {
  return JSON.parse(decoder.decode(frame.payload));
}

export function decodeRelayText(frame: RelayFrame): string {
  return decoder.decode(frame.payload);
}

export const RELAY_HOP_BY_HOP_HEADERS: ReadonlySet<string> = new Set([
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
