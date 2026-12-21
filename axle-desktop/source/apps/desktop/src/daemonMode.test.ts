import { afterEach, describe, expect, it } from "vite-plus/test";

import { isDaemonMode, resolveDaemonArgs } from "./daemonMode.ts";

const originalArgv = [...process.argv];
const originalDaemonEnv = process.env.AXLE_DAEMON;

afterEach(() => {
  process.argv = [...originalArgv];
  if (originalDaemonEnv === undefined) {
    delete process.env.AXLE_DAEMON;
  } else {
    process.env.AXLE_DAEMON = originalDaemonEnv;
  }
});

describe("isDaemonMode", () => {
  it("recognises the environment marker the service units set", () => {
    process.argv = ["/usr/bin/electron", "/app"];
    process.env.AXLE_DAEMON = "1";
    expect(isDaemonMode()).toBe(true);
  });

  it("recognises the daemon run subcommand used by launchd and schtasks", () => {
    delete process.env.AXLE_DAEMON;
    process.argv = ["/Applications/Axle.app/Contents/MacOS/Axle", "daemon", "run", "--no-browser"];
    expect(isDaemonMode()).toBe(true);
  });

  it("does not treat an ordinary launch as a daemon", () => {
    delete process.env.AXLE_DAEMON;
    process.argv = ["/Applications/Axle.app/Contents/MacOS/Axle"];
    expect(isDaemonMode()).toBe(false);
  });

  it("does not treat a bare daemon mention as a daemon launch", () => {
    delete process.env.AXLE_DAEMON;
    process.argv = ["/Applications/Axle.app/Contents/MacOS/Axle", "daemon"];
    expect(isDaemonMode()).toBe(false);
  });
});

describe("resolveDaemonArgs", () => {
  it("forwards the host the service unit asked for", () => {
    // The unit records the full command; dropping --host left the daemon on
    // loopback and unreachable from the phone it exists to serve.
    expect(
      resolveDaemonArgs([
        "/home/me/Applications/Axle.AppImage",
        "daemon",
        "run",
        "--no-browser",
        "--host",
        "0.0.0.0",
      ]),
    ).toEqual(["daemon", "run", "--no-browser", "--host", "0.0.0.0"]);
  });

  it("forwards port and base-dir too", () => {
    expect(
      resolveDaemonArgs(["/app", "daemon", "run", "--port", "4000", "--base-dir", "/data"]),
    ).toEqual(["daemon", "run", "--port", "4000", "--base-dir", "/data"]);
  });

  it("drops Electron's own switches ahead of the subcommand", () => {
    expect(
      resolveDaemonArgs(["/app", "--no-sandbox", "daemon", "run", "--host", "0.0.0.0"]),
    ).toEqual(["daemon", "run", "--host", "0.0.0.0"]);
  });

  it("falls back to the defaults when argv carries no subcommand", () => {
    expect(resolveDaemonArgs(["/app"])).toEqual(["daemon", "run", "--no-browser"]);
  });

  it("falls back when 'daemon' is the final argument", () => {
    expect(resolveDaemonArgs(["/app", "daemon"])).toEqual(["daemon", "run", "--no-browser"]);
  });
});
