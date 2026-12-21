import { describe, expect, it } from "vite-plus/test";

import { browserProfilePartition } from "./browserProfileSelection";

const partitions = {
  partition: "persist:t3code-preview-a4d26868017c0ccffe2e",
  temporaryPartition: "t3code-preview-temporary",
};

describe("browserProfilePartition", () => {
  it("uses the persistent partition when the profile setting is enabled", () => {
    expect(browserProfilePartition(partitions, true)).toBe(partitions.partition);
    expect(browserProfilePartition(partitions, true).startsWith("persist:")).toBe(true);
  });

  it("uses the in-memory partition when the profile setting is disabled", () => {
    expect(browserProfilePartition(partitions, false)).toBe(partitions.temporaryPartition);
    expect(browserProfilePartition(partitions, false).startsWith("persist:")).toBe(false);
  });
});
