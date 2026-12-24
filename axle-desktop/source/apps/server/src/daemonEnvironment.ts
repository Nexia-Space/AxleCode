import * as NodePath from "node:path";

const ASAR_SEGMENT = /[\\/]app\.asar(?=[\\/]|$)/u;

/**
 * Settings the desktop app gives every server it starts, for a daemon that the
 * operating system started instead.
 *
 * The engine matters most. Without its path the server looks for `axle` on
 * PATH, and inside an AppImage that finds the desktop app, which has the same
 * name and answers every chat with "bad option: --json-stream".
 *
 * Returns only what is missing, so anything set on purpose is kept.
 */
export function packagedDaemonEnvironment(input: {
  readonly entryScript: string | undefined;
  readonly platform: NodeJS.Platform;
  readonly stateDir: string;
  readonly environment: NodeJS.ProcessEnv;
}): Readonly<Record<string, string>> {
  // The entry script lives in `<resources>/app.asar/...` on every platform.
  const asar = input.entryScript === undefined ? null : ASAR_SEGMENT.exec(input.entryScript);
  if (input.entryScript === undefined || asar === null) return {};
  const path = input.platform === "win32" ? NodePath.win32 : NodePath.posix;
  const resources = input.entryScript.slice(0, asar.index);
  const packaged = {
    AXLE_BINARY_PATH: path.join(
      resources,
      "axle",
      input.platform === "win32" ? "axle.exe" : "axle",
    ),
    AXLE_RESOURCES_DIR: resources,
    AXLE_CODEX_HOME: path.join(input.stateDir, "chatgpt-auth"),
  };
  return Object.fromEntries(
    Object.entries(packaged).filter(([name]) => !input.environment[name]?.trim()),
  );
}
