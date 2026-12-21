export const FrameType = Object.freeze({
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
});

export const FRAME_HEADER_BYTES = 5;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function encodeFrame(type, channel, payload = new Uint8Array(0)) {
  const body = payload instanceof Uint8Array ? payload : new Uint8Array(payload);
  const frame = new Uint8Array(FRAME_HEADER_BYTES + body.byteLength);
  frame[0] = type;
  new DataView(frame.buffer).setUint32(1, channel >>> 0);
  frame.set(body, FRAME_HEADER_BYTES);
  return frame;
}

export function encodeJsonFrame(type, channel, value) {
  return encodeFrame(type, channel, encoder.encode(JSON.stringify(value)));
}

export function decodeFrame(value) {
  const bytes =
    value instanceof Uint8Array
      ? value
      : new Uint8Array(value instanceof ArrayBuffer ? value : value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength));
  if (bytes.byteLength < FRAME_HEADER_BYTES) {
    throw new RangeError(`Relay frame needs ${FRAME_HEADER_BYTES} bytes, received ${bytes.byteLength}`);
  }
  return {
    type: bytes[0],
    channel: new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(1),
    payload: bytes.subarray(FRAME_HEADER_BYTES),
  };
}

export function decodeJsonPayload(frame) {
  return JSON.parse(decoder.decode(frame.payload));
}

export function decodeText(frame) {
  return decoder.decode(frame.payload);
}
