// @effect-diagnostics nodeBuiltinImport:off globalFetch:off globalTimers:off globalDate:off - runs before the Effect runtime exists
import * as NodeChildProcess from "node:child_process";
import * as NodeFsPromises from "node:fs/promises";
import * as NodePath from "node:path";

import type { DesktopRemoteAccessLifetime } from "@axle/contracts";
import * as Electron from "electron";

/**
 * Registering the background service on behalf of the user.
 *
 * The daemon is what keeps a phone connected after the window closes, so it is
 * not something the user opts into — the app registers it on launch, using the
 * lifetime they picked in Settings → Remote access. The work is delegated to
 * the bundled server's `daemon ensure`, which owns every platform's service
 * format and only writes when the service is missing, broken, or recorded a
 * different lifetime or host.
 *
 * Deliberately best-effort. A user whose session forbids login services (no
 * systemd user instance, a locked-down login agent) must still get a working
 * window, so a failure here is logged and otherwise ignored.
 */

/** Mirrors daemonMode's appRoot: the asar path when packaged, the repo root in development. */
const serverEntryPath = (dirname: string): string => {
  const appRoot = Electron.app.isPackaged
    ? Electron.app.getAppPath()
    : NodePath.resolve(dirname, "../../..");
  return NodePath.join(appRoot, "apps/server/dist/bin.mjs");
};

const READINESS_PATH = "/.well-known/t3/environment";
// A cold start resolves the login shell and opens the database, which has been
// seen to take over 20 seconds. Giving up early starts a second server.
const DEFAULT_READINESS_TIMEOUT_MS = 60_000;
const READINESS_POLL_INTERVAL_MS = 200;
const READINESS_PROBE_TIMEOUT_MS = 1_000;

export interface EnsureDaemonServiceOptions {
  /** `__dirname` of the caller, used to locate the server bundle. */
  readonly dirname: string;
  /** How long the service should live; see DesktopRemoteAccessLifetime. */
  readonly lifetime: DesktopRemoteAccessLifetime;
  /** Host the service should bind when this call is the one that installs it. */
  readonly host?: string | undefined;
  /** `<stateDir>/server-runtime.json`, written by the daemon once it serves. */
  readonly runtimeStatePath: string;
  /** How long to wait for the daemon to answer before opening the window. */
  readonly readinessTimeoutMs?: number;
}

const isProcessAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Whether the daemon recorded in the runtime state file is actually answering.
 *
 * Checking the file alone is not enough: it survives a crash and a shutdown, so
 * a stale entry would otherwise make the app wait on a process that is gone.
 */
const daemonIsReady = async (runtimeStatePath: string): Promise<boolean> => {
  let parsed: { readonly role?: string; readonly pid?: number; readonly origin?: string };
  try {
    parsed = JSON.parse(await NodeFsPromises.readFile(runtimeStatePath, "utf8"));
  } catch {
    return false;
  }
  if (parsed.role !== "daemon" || typeof parsed.pid !== "number" || !isProcessAlive(parsed.pid)) {
    return false;
  }
  if (typeof parsed.origin !== "string") return false;
  try {
    const response = await fetch(new URL(READINESS_PATH, parsed.origin), {
      signal: AbortSignal.timeout(READINESS_PROBE_TIMEOUT_MS),
    });
    return response.ok;
  } catch {
    return false;
  }
};

const waitForDaemonReady = async (
  runtimeStatePath: string,
  timeoutMs: number,
): Promise<boolean> => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await daemonIsReady(runtimeStatePath)) return true;
    await sleep(READINESS_POLL_INTERVAL_MS);
  }
  return false;
};

/**
 * Resolves once the ensure attempt finishes. Never rejects.
 *
 * When the daemon was installed or restarted, this also waits for it to answer
 * before resolving: the caller is about to pick a backend port, and attaching
 * to a daemon that has not written its runtime state yet would make the app
 * start a second backend and leave the phone pointed at a dead port.
 */
export async function ensureDaemonService(options: EnsureDaemonServiceOptions): Promise<void> {
  const args = [
    serverEntryPath(options.dirname),
    "daemon",
    "ensure",
    "--lifetime",
    options.lifetime,
  ];
  if (options.host !== undefined && options.host.length > 0) {
    args.push("--host", options.host);
  }

  const exitCode = await new Promise<number | null>((resolve) => {
    let child: NodeChildProcess.ChildProcess;
    try {
      child = NodeChildProcess.spawn(process.execPath, args, {
        stdio: ["ignore", "pipe", "pipe"],
        env: {
          ...process.env,
          // Re-enter the Electron binary as Node, the same way the app starts
          // its own backend.
          ELECTRON_RUN_AS_NODE: "1",
          // Tells the installer that execPath is a packaged app binary, so it
          // records the stable launcher path instead of a per-launch mount.
          ...(Electron.app.isPackaged ? { AXLE_PACKAGED: "1" } : {}),
          // Must not leak in, or the child would come up as a daemon itself.
          AXLE_DAEMON: undefined,
        },
      });
    } catch (error) {
      process.stderr.write(`Axle could not register its background service: ${String(error)}\n`);
      resolve(null);
      return;
    }

    let stderr = "";
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.once("error", (error) => {
      process.stderr.write(`Axle could not register its background service: ${error.message}\n`);
      resolve(null);
    });
    child.once("close", (code) => {
      if (code !== 0) {
        process.stderr.write(
          `Axle could not register its background service (exit ${String(code)}). ${stderr.trim()}\n`,
        );
      }
      resolve(code);
    });
  });

  // `while-open` intentionally has no service, and a failed ensure has nothing
  // to wait for. Either way the app's own backend is the fallback.
  if (options.lifetime === "while-open" || exitCode !== 0) {
    return;
  }

  const ready = await waitForDaemonReady(
    options.runtimeStatePath,
    options.readinessTimeoutMs ?? DEFAULT_READINESS_TIMEOUT_MS,
  );
  if (!ready) {
    process.stderr.write(
      "Axle started its background service but it is not answering yet; using an in-app backend instead.\n",
    );
  }
}
