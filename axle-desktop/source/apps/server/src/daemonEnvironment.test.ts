import { describe, expect, it } from "vite-plus/test";

import { packagedDaemonEnvironment } from "./daemonEnvironment.ts";

const linux = {
  entryScript: "/tmp/.mount_Axle.Ab12/resources/app.asar/apps/server/dist/bin.mjs",
  platform: "linux",
  stateDir: "/home/me/.axle-desktop/userdata",
  environment: {},
} as const;

describe("packagedDaemonEnvironment", () => {
  it("points the daemon at the bundled engine, not at whatever `axle` is on PATH", () => {
    expect(packagedDaemonEnvironment(linux)).toEqual({
      AXLE_BINARY_PATH: "/tmp/.mount_Axle.Ab12/resources/axle/axle",
      AXLE_RESOURCES_DIR: "/tmp/.mount_Axle.Ab12/resources",
      AXLE_CODEX_HOME: "/home/me/.axle-desktop/userdata/chatgpt-auth",
    });
    expect(
      packagedDaemonEnvironment({
        ...linux,
        platform: "win32",
        entryScript: "C:\\Axle\\resources\\app.asar\\apps\\server\\dist\\bin.mjs",
      }).AXLE_BINARY_PATH,
    ).toBe("C:\\Axle\\resources\\axle\\axle.exe");
    expect(
      packagedDaemonEnvironment({
        ...linux,
        platform: "darwin",
        entryScript: "/Applications/Axle.app/Contents/Resources/app.asar/apps/server/dist/bin.mjs",
      }).AXLE_BINARY_PATH,
    ).toBe("/Applications/Axle.app/Contents/Resources/axle/axle");
  });

  it("keeps settings made on purpose and leaves unpackaged servers alone", () => {
    expect(
      packagedDaemonEnvironment({ ...linux, environment: { AXLE_BINARY_PATH: "/opt/axle" } }),
    ).not.toHaveProperty("AXLE_BINARY_PATH");
    expect(
      packagedDaemonEnvironment({ ...linux, entryScript: "/src/apps/server/dist/bin.mjs" }),
    ).toEqual({});
    expect(packagedDaemonEnvironment({ ...linux, entryScript: undefined })).toEqual({});
  });
});
