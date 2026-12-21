import assert from "node:assert/strict";
import test from "node:test";

import {
  FrameType,
  decodeFrame,
  decodeJsonPayload,
  encodeFrame,
  encodeJsonFrame,
} from "./protocol.js";

test("round-trips binary frames with a channel", () => {
  const frame = encodeFrame(FrameType.data, 1234, new Uint8Array([1, 2, 3]));
  const decoded = decodeFrame(frame);
  assert.equal(decoded.type, FrameType.data);
  assert.equal(decoded.channel, 1234);
  assert.deepEqual([...decoded.payload], [1, 2, 3]);
});

test("round-trips json frames", () => {
  const decoded = decodeFrame(
    encodeJsonFrame(FrameType.openRequest, 7, { method: "GET", path: "/ws" }),
  );
  assert.deepEqual(decodeJsonPayload(decoded), { method: "GET", path: "/ws" });
});

test("accepts an array buffer from the socket layer", () => {
  const frame = encodeFrame(FrameType.text, 3, new TextEncoder().encode("hi"));
  const decoded = decodeFrame(frame.buffer.slice(frame.byteOffset, frame.byteOffset + frame.byteLength));
  assert.equal(decoded.channel, 3);
});

test("rejects frames shorter than the header", () => {
  assert.throws(() => decodeFrame(new Uint8Array([1, 2])), RangeError);
});
