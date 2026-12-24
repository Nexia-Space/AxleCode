// @effect-diagnostics nodeBuiltinImport:off preferSchemaOverJson:off globalTimers:off globalDate:off
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { Command, Flag } from "effect/unstable/cli";
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFs from "node:fs";
import * as NodeOs from "node:os";
import * as NodePath from "node:path";

import * as ServerConfig from "./config.ts";
import { runServerCommand } from "./cli/server.ts";
import { sharedServerCommandFlags, type CliServerFlags } from "./cli/config.ts";
import { packagedDaemonEnvironment } from "./daemonEnvironment.ts";
import {
  daemonLauncherEnvironmentFromProcess,
  installedCommandFromLaunchdPlist,
  installedCommandFromSystemdUnit,
  installedHostFromLaunchdPlist,
  installedHostFromSystemdUnit,
  installedLifetimeFromLaunchdPlist,
  installedLifetimeFromSystemdUnit,
  resolveDaemonLauncher,
  type DaemonLauncherCommand,
} from "./daemonLauncher.ts";
import { initialSelfRetireState, nextSelfRetireState } from "./daemonSelfRetire.ts";

const SERVICE_NAME = "com.axle.desktop-daemon";
const LINUX_SERVICE_NAME = "axle-daemon.service";
const WINDOWS_TASK_NAME = "Axle Desktop Daemon";
const DEFAULT_DAEMON_BASE_DIR = NodePath.join(NodeOs.homedir(), ".axle-desktop");

/**
 * How long the installed service may live.
 *
 * - `always-on`: a login service, so remote access returns after a reboot.
 * - `until-shutdown`: started on demand and left running after Axle quits; it
 *   dies with the machine and never comes back on its own.
 * - `while-open`: no service at all. Remote access is just the app's own
 *   backend and ends when the app exits.
 */
type DaemonLifetime = "always-on" | "until-shutdown" | "while-open";

const DEFAULT_DAEMON_LIFETIME: DaemonLifetime = "until-shutdown";

const daemonLifetimeFlag = Flag.string("lifetime").pipe(
  Flag.withDescription("Service lifetime: always-on, until-shutdown, or while-open."),
  Flag.optional,
);

const daemonHostFlag = Flag.string("host").pipe(
  Flag.withDescription("Host/interface for the daemon (127.0.0.1 by default)."),
  Flag.optional,
);
const daemonPortFlag = Flag.integer("port").pipe(
  Flag.withDescription("Port for the daemon HTTP/WebSocket server."),
  Flag.optional,
);
const daemonBaseDirFlag = Flag.string("base-dir").pipe(
  Flag.withDescription("Axle data directory used by the daemon."),
  Flag.optional,
);

const daemonServiceFlags = {
  host: daemonHostFlag,
  port: daemonPortFlag,
  baseDir: daemonBaseDirFlag,
  lifetime: daemonLifetimeFlag,
} as const;

type DaemonServiceFlags = {
  readonly host: Option.Option<string>;
  readonly port: Option.Option<number>;
  readonly baseDir: Option.Option<string>;
  readonly lifetime: Option.Option<string>;
};

const isDaemonLifetime = (value: string | undefined): value is DaemonLifetime =>
  value === "always-on" || value === "until-shutdown" || value === "while-open";

const daemonLifetime = (flags: DaemonServiceFlags): DaemonLifetime => {
  const requested = Option.getOrUndefined(flags.lifetime);
  return isDaemonLifetime(requested) ? requested : DEFAULT_DAEMON_LIFETIME;
};

const shellQuote = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`;

/**
 * Throws DaemonLauncherUnstableError rather than recording a command that only
 * resolves for the lifetime of this process — see daemonLauncher.ts.
 */
const daemonLauncher = (): DaemonLauncherCommand =>
  // The bundled server has no Electron to ask, so the desktop app sets this
  // when it installs the service on our behalf. Absent means the standalone
  // CLI, where execPath and argv[1] are already stable paths.
  resolveDaemonLauncher(daemonLauncherEnvironmentFromProcess(process.env.AXLE_PACKAGED === "1"));

const daemonInvocation = (flags: DaemonServiceFlags): ReadonlyArray<string> => {
  const launcher = daemonLauncher();
  const args = [...launcher.args, "daemon", "run", "--no-browser"];
  const host = Option.getOrUndefined(flags.host);
  const port = Option.getOrUndefined(flags.port);
  const baseDir = Option.getOrUndefined(flags.baseDir);
  if (host !== undefined) args.push("--host", host);
  if (port !== undefined) args.push("--port", String(port));
  if (baseDir !== undefined) args.push("--base-dir", baseDir);
  return args;
};

const daemonInvocationString = (flags: DaemonServiceFlags): string =>
  [daemonLauncher().command, ...daemonInvocation(flags)].map(shellQuote).join(" ");

/** Windows command-line quoting; single quotes are literal to CreateProcess. */
const windowsQuote = (value: string): string =>
  /[\s"]/.test(value) ? `"${value.replaceAll('"', '\\"')}"` : value;

const windowsInvocationString = (flags: DaemonServiceFlags): string =>
  [daemonLauncher().command, ...daemonInvocation(flags)].map(windowsQuote).join(" ");

const resolveStatePath = (flags: DaemonServiceFlags): string => {
  const baseDir =
    Option.getOrUndefined(flags.baseDir) ??
    process.env.T3CODE_HOME ??
    process.env.AXLE_HOME ??
    DEFAULT_DAEMON_BASE_DIR;
  return NodePath.join(baseDir, "userdata", "server-runtime.json");
};

const resolveBaseDir = (flags: Pick<DaemonServiceFlags, "baseDir">): string =>
  Option.getOrUndefined(flags.baseDir) ??
  process.env.T3CODE_HOME ??
  process.env.AXLE_HOME ??
  DEFAULT_DAEMON_BASE_DIR;

/**
 * Where Windows remembers which lifetime installed the daemon.
 *
 * A scheduled task is a name, not a readable unit: unlike systemd and launchd
 * there is no file to inspect for the choice that produced it. Without a
 * record, switching from `until-shutdown` to `always-on` would look exactly
 * like an already-running install and silently never create the logon task.
 */
const windowsServiceRecordPath = (flags?: DaemonServiceFlags): string =>
  NodePath.join(
    resolveBaseDir(flags ?? { baseDir: Option.none() }),
    "userdata",
    "daemon-service.json",
  );

interface WindowsServiceRecord {
  readonly lifetime: DaemonLifetime;
  readonly host: string;
}

const writeWindowsServiceRecord = (flags: DaemonServiceFlags, lifetime: DaemonLifetime): void => {
  writeText(
    windowsServiceRecordPath(flags),
    `${JSON.stringify({ lifetime, host: requestedHost(flags) })}\n`,
  );
};

const readWindowsServiceRecord = (flags: DaemonServiceFlags): WindowsServiceRecord | null => {
  try {
    const parsed = JSON.parse(NodeFs.readFileSync(windowsServiceRecordPath(flags), "utf8")) as {
      readonly lifetime?: string;
      readonly host?: string;
    };
    if (parsed.lifetime === undefined || !isDaemonLifetime(parsed.lifetime)) return null;
    return { lifetime: parsed.lifetime, host: parsed.host ?? "" };
  } catch {
    return null;
  }
};

const ensureDesktopBootstrapToken = (flags: Pick<DaemonServiceFlags, "baseDir">): string => {
  const tokenPath = NodePath.join(resolveBaseDir(flags), "userdata", "daemon-desktop-token");
  try {
    const existing = NodeFs.readFileSync(tokenPath, "utf8").trim();
    if (existing.length > 0) return existing;
  } catch {
    // The daemon creates the credential on first start.
  }
  const token = NodeCrypto.randomBytes(32).toString("hex");
  NodeFs.mkdirSync(NodePath.dirname(tokenPath), { recursive: true });
  NodeFs.writeFileSync(tokenPath, `${token}\n`, { encoding: "utf8", mode: 0o600 });
  try {
    NodeFs.chmodSync(tokenPath, 0o600);
  } catch {
    // Windows does not support POSIX file modes; the user service still owns
    // the file inside the user's private data directory.
  }
  return token;
};

const writeText = (path: string, contents: string): void => {
  NodeFs.mkdirSync(NodePath.dirname(path), { recursive: true });
  NodeFs.writeFileSync(path, contents, "utf8");
};

const runCommand = (command: string, args: ReadonlyArray<string>): void => {
  NodeChildProcess.spawnSync(command, args, { stdio: "inherit" });
};

/**
 * Where macOS records the agent.
 *
 * A plist in `~/Library/LaunchAgents` is loaded at every login, which is
 * exactly what `always-on` wants and exactly what `until-shutdown` must avoid.
 * The latter therefore lives outside that directory and is bootstrapped by
 * hand, so it lasts for the current session only.
 */
const macServicePaths = (): {
  readonly login: string;
  readonly onDemand: string;
} => ({
  login: NodePath.join(NodeOs.homedir(), "Library", "LaunchAgents", `${SERVICE_NAME}.plist`),
  onDemand: NodePath.join(
    NodeOs.homedir(),
    "Library",
    "Application Support",
    "Axle",
    "launchd",
    `${SERVICE_NAME}.plist`,
  ),
});

const linuxServicePath = (): string =>
  NodePath.join(
    process.env.XDG_CONFIG_HOME ?? NodePath.join(NodeOs.homedir(), ".config"),
    "systemd",
    "user",
    LINUX_SERVICE_NAME,
  );

const installMacService = (flags: DaemonServiceFlags, lifetime: DaemonLifetime): string => {
  const paths = macServicePaths();
  const servicePath = lifetime === "always-on" ? paths.login : paths.onDemand;
  const otherPath = lifetime === "always-on" ? paths.onDemand : paths.login;
  const programArguments = daemonInvocation(flags)
    .map(
      (argument) =>
        `    <string>${argument.replaceAll("&", "&amp;").replaceAll("<", "&lt;")}</string>`,
    )
    .join("\n");
  const domain = `gui/${process.getuid?.() ?? ""}`;
  // Drop whatever an earlier lifetime left behind first, so a login agent does
  // not reappear at the next login just because it was installed once.
  runCommand("launchctl", ["bootout", domain, paths.login]);
  runCommand("launchctl", ["bootout", domain, paths.onDemand]);
  NodeFs.rmSync(otherPath, { force: true });
  writeText(
    servicePath,
    `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>${SERVICE_NAME}</string>
  <key>AxleLifetime</key><string>${lifetime}</string>
  <key>AxleHost</key><string>${requestedHost(flags)}</string>
  <key>ProgramArguments</key><array>
${programArguments}
  </array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ProcessType</key><string>Interactive</string>
</dict></plist>
`,
  );
  runCommand("launchctl", ["bootstrap", domain, servicePath]);
  runCommand("launchctl", ["enable", `${domain}/${SERVICE_NAME}`]);
  return servicePath;
};

const installLinuxService = (flags: DaemonServiceFlags, lifetime: DaemonLifetime): string => {
  const servicePath = linuxServicePath();
  // `always-on` is the only lifetime that may start before the app does, so it
  // is the only one that gets an [Install] section. Leaving it out keeps
  // systemd from ever bringing the daemon back at login on its own.
  const installSection = lifetime === "always-on" ? "\n[Install]\nWantedBy=default.target\n" : "";
  writeText(
    servicePath,
    `# AxleLifetime=${lifetime}
# AxleHost=${requestedHost(flags)}
[Unit]
Description=Axle desktop daemon
After=network-online.target

[Service]
ExecStart=${daemonInvocationString(flags)}
Restart=on-failure
RestartSec=2
Environment=AXLE_DAEMON=1
${installSection}`,
  );
  runCommand("systemctl", ["--user", "daemon-reload"]);
  if (lifetime === "always-on") {
    runCommand("systemctl", ["--user", "enable", LINUX_SERVICE_NAME]);
  } else {
    // Clears the enable symlink a previous lifetime created. Harmless when the
    // unit has no [Install] section: systemd just reports nothing to disable.
    runCommand("systemctl", ["--user", "disable", LINUX_SERVICE_NAME]);
  }
  // Restart rather than start: an install only happens when the unit was
  // missing, broken, or recorded a different lifetime, so a process left over
  // from the old unit must be replaced.
  runCommand("systemctl", ["--user", "restart", LINUX_SERVICE_NAME]);
  return servicePath;
};

const removeWindowsTask = (): void => {
  runCommand("schtasks.exe", ["/End", "/TN", WINDOWS_TASK_NAME]);
  runCommand("schtasks.exe", ["/Delete", "/TN", WINDOWS_TASK_NAME, "/F"]);
};

/**
 * Start the daemon for this session only.
 *
 * Windows has no per-user login service equivalent to systemd's, so a lifetime
 * that must not survive a login uses a detached child instead. It is a child of
 * this process in name only: `detached` plus `unref` let it outlive Axle, and
 * the OS terminates it at shutdown like any other process.
 */
const startDetachedWindowsDaemon = (flags: DaemonServiceFlags): void => {
  const launcher = daemonLauncher();
  const child = NodeChildProcess.spawn(launcher.command, [...daemonInvocation(flags)], {
    detached: true,
    stdio: "ignore",
    windowsHide: true,
    env: { ...process.env, ...launcher.env, AXLE_DAEMON: "1" },
  });
  child.unref();
};

const installWindowsService = (flags: DaemonServiceFlags, lifetime: DaemonLifetime): string => {
  const taskName = WINDOWS_TASK_NAME;
  if (lifetime === "always-on") {
    runCommand("schtasks.exe", [
      "/Create",
      "/TN",
      taskName,
      "/TR",
      windowsInvocationString(flags),
      "/SC",
      "ONLOGON",
      "/RL",
      "LIMITED",
      "/F",
    ]);
    runCommand("schtasks.exe", ["/Run", "/TN", taskName]);
    writeWindowsServiceRecord(flags, lifetime);
    return taskName;
  }
  // Anything the ONLOGON task would start must go first, otherwise the daemon
  // comes back at the next login regardless of what the user chose.
  removeWindowsTask();
  startDetachedWindowsDaemon(flags);
  writeWindowsServiceRecord(flags, lifetime);
  return `${taskName} (this session)`;
};

const installService = (flags: DaemonServiceFlags, lifetime: DaemonLifetime): string => {
  switch (process.platform) {
    case "darwin":
      return installMacService(flags, lifetime);
    case "win32":
      return installWindowsService(flags, lifetime);
    default:
      return installLinuxService(flags, lifetime);
  }
};

/** Synchronous pause; the ensure helper runs in its own short-lived process. */
const sleepSync = (ms: number): void => {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
};

/**
 * Stop the daemon recorded in the runtime state file, if it is still alive.
 *
 * The service manager only knows about services it installed. A daemon started
 * by an earlier lifetime has no unit to stop — most notably Windows' detached
 * child — and would keep the phone connected after Axle quits, which
 * `while-open` must not allow. The recorded pid is the only handle left.
 *
 * The file outlives the process it describes, so a dead pid is removed here
 * too; leaving it behind makes the next backend resolution treat a daemon that
 * will never answer as a candidate.
 */
const stopRecordedDaemon = (statePath: string): void => {
  let pid: number;
  try {
    const state = JSON.parse(NodeFs.readFileSync(statePath, "utf8")) as {
      readonly role?: string;
      readonly pid?: number;
    };
    if (state.role !== "daemon" || typeof state.pid !== "number") return;
    pid = state.pid;
  } catch {
    return;
  }
  if (pid === process.pid) {
    // Self-retire: the caller is the daemon and exits on its own right after
    // this. Clear the record without signalling ourselves.
    NodeFs.rmSync(statePath, { force: true });
    return;
  }
  if (NodeProcessIsAlive(pid)) {
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      // Already gone, or not ours to signal.
    }
    // SIGTERM lets the server close listeners and clear its runtime file;
    // SIGKILL is the fallback for a daemon that ignores it.
    const deadline = Date.now() + 2_000;
    while (Date.now() < deadline && NodeProcessIsAlive(pid)) {
      sleepSync(50);
    }
    if (NodeProcessIsAlive(pid)) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // Best effort; the process may have exited between the check and kill.
      }
    }
  }
  NodeFs.rmSync(statePath, { force: true });
};

const uninstallService = (flags?: DaemonServiceFlags): void => {
  if (process.platform === "darwin") {
    const paths = macServicePaths();
    const domain = `gui/${process.getuid?.() ?? ""}`;
    runCommand("launchctl", ["bootout", domain, paths.login]);
    runCommand("launchctl", ["bootout", domain, paths.onDemand]);
    NodeFs.rmSync(paths.login, { force: true });
    NodeFs.rmSync(paths.onDemand, { force: true });
  } else if (process.platform === "win32") {
    removeWindowsTask();
    NodeFs.rmSync(windowsServiceRecordPath(flags), { force: true });
  } else {
    runCommand("systemctl", ["--user", "disable", "--now", LINUX_SERVICE_NAME]);
    NodeFs.rmSync(linuxServicePath(), { force: true });
    runCommand("systemctl", ["--user", "daemon-reload"]);
  }
  // `disable --now` and `bootout` stop what the manager started, but not a
  // daemon whose unit was already gone or that was spawned directly.
  stopRecordedDaemon(
    resolveStatePath(
      flags ?? {
        host: Option.none(),
        port: Option.none(),
        baseDir: Option.none(),
        lifetime: Option.none(),
      },
    ),
  );
};

/** Where this platform records the user service, or null on Windows (a task name). */
const serviceFilePath = (): string | null => {
  if (process.platform === "darwin") {
    const paths = macServicePaths();
    if (NodeFs.existsSync(paths.login)) return paths.login;
    if (NodeFs.existsSync(paths.onDemand)) return paths.onDemand;
    return paths.login;
  }
  if (process.platform === "win32") {
    return null;
  }
  return linuxServicePath();
};

type DaemonServiceHealth =
  | { readonly _tag: "absent" }
  | {
      readonly _tag: "healthy";
      readonly command: string;
      readonly lifetime: DaemonLifetime | null;
      readonly host: string | null;
    }
  /** The unit is correct but switched off, so nothing is actually serving. */
  | {
      readonly _tag: "stopped";
      readonly command: string;
      readonly lifetime: DaemonLifetime | null;
      readonly host: string | null;
    }
  /** Installed, but the app it starts is gone — an upgrade moved it, or it was deleted. */
  | { readonly _tag: "stale"; readonly command: string | null };

const commandSucceeds = (command: string, args: ReadonlyArray<string>): boolean => {
  try {
    return NodeChildProcess.spawnSync(command, args, { stdio: "ignore" }).status === 0;
  } catch {
    return false;
  }
};

/**
 * Whether the service manager will actually keep the daemon running.
 *
 * A unit file on disk proves nothing: it can be present but disabled or
 * stopped, which is indistinguishable from uninstalled as far as the user's
 * phone is concerned. Deliberately checks only `is-active`: `until-shutdown`
 * and `always-on` install the same kind of unit, and only the latter is
 * enabled at login.
 */
const serviceIsLive = (): boolean => {
  if (process.platform === "darwin") {
    const domain = `gui/${process.getuid?.() ?? ""}`;
    return commandSucceeds("launchctl", ["print", `${domain}/${SERVICE_NAME}`]);
  }
  if (process.platform === "win32") {
    return commandSucceeds("schtasks.exe", ["/Query", "/TN", WINDOWS_TASK_NAME]);
  }
  return commandSucceeds("systemctl", ["--user", "is-active", "--quiet", LINUX_SERVICE_NAME]);
};

/** Enable and start an existing unit without rewriting it. */
const startExistingService = (): void => {
  if (process.platform === "darwin") {
    const path = serviceFilePath();
    const domain = `gui/${process.getuid?.() ?? ""}`;
    if (path !== null) runCommand("launchctl", ["bootstrap", domain, path]);
    runCommand("launchctl", ["enable", `${domain}/${SERVICE_NAME}`]);
    return;
  }
  if (process.platform === "win32") {
    runCommand("schtasks.exe", ["/Run", "/TN", WINDOWS_TASK_NAME]);
    return;
  }
  // Start only. Enabling here would turn `until-shutdown` into a login
  // service on the next reboot, which is the opposite of what it promises.
  runCommand("systemctl", ["--user", "start", LINUX_SERVICE_NAME]);
};

/** The host the daemon should bind, matching the server's own default. */
const requestedHost = (flags: DaemonServiceFlags): string =>
  Option.getOrElse(flags.host, () => "127.0.0.1");

/**
 * Whether a daemon process recorded by this data directory is still alive.
 *
 * Used on Windows, where the service is a scheduled task with no readable
 * unit, and as a fallback wherever a leftover runtime file could otherwise be
 * mistaken for a running service.
 */
const daemonProcessIsRunning = (flags: DaemonServiceFlags): boolean => {
  try {
    const state = JSON.parse(NodeFs.readFileSync(resolveStatePath(flags), "utf8")) as {
      readonly role?: string;
      readonly pid?: number;
    };
    return (
      state.role === "daemon" && typeof state.pid === "number" && NodeProcessIsAlive(state.pid)
    );
  } catch {
    return false;
  }
};

/**
 * Whether an installed service still points at an app that exists.
 *
 * A unit naming a missing executable is the signature of an app that was
 * deleted or replaced. systemd keeps retrying it until the start limit, so it
 * never serves anything; the useful response is to clear it out rather than
 * leave litter behind in the user's login services.
 */
const inspectDaemonService = (): DaemonServiceHealth => {
  const path = serviceFilePath();
  // Windows exposes no readable unit, so trust the scheduled task and leave it.
  if (path === null) return { _tag: "absent" };
  let contents: string;
  try {
    contents = NodeFs.readFileSync(path, "utf8");
  } catch {
    return { _tag: "absent" };
  }
  const command =
    process.platform === "darwin"
      ? installedCommandFromLaunchdPlist(contents)
      : installedCommandFromSystemdUnit(contents);
  const lifetime =
    process.platform === "darwin"
      ? installedLifetimeFromLaunchdPlist(contents)
      : installedLifetimeFromSystemdUnit(contents);
  const host =
    process.platform === "darwin"
      ? installedHostFromLaunchdPlist(contents)
      : installedHostFromSystemdUnit(contents);
  if (command === null) return { _tag: "stale", command: null };
  if (!NodeFs.existsSync(command)) return { _tag: "stale", command };
  return serviceIsLive()
    ? { _tag: "healthy", command, lifetime, host }
    : { _tag: "stopped", command, lifetime, host };
};

export type DaemonEnsureOutcome =
  | { readonly _tag: "installed"; readonly service: string }
  | { readonly _tag: "repaired"; readonly service: string; readonly previousCommand: string | null }
  | { readonly _tag: "started"; readonly command: string }
  | { readonly _tag: "unchanged"; readonly command: string }
  /** `while-open`: no service may exist, the app's own backend is the server. */
  | { readonly _tag: "disabled" };

/**
 * Install the service when it is missing or broken, and otherwise leave it
 * exactly as it is.
 *
 * Deliberately not idempotent-by-rewrite: a unit the user installed by hand may
 * carry flags the app knows nothing about (a `--host`, a custom `--base-dir`),
 * and rewriting it on every launch would silently discard them. The exception
 * is a recorded lifetime or host that no longer matches the request: those
 * change what the service does on the next login, so the unit must follow.
 */
export const ensureDaemonService = (flags: DaemonServiceFlags): DaemonEnsureOutcome => {
  const lifetime = daemonLifetime(flags);
  const host = requestedHost(flags);

  // `while-open` promises that quitting Axle ends remote access. Any installed
  // service from an earlier lifetime contradicts that, so remove it first.
  if (lifetime === "while-open") {
    uninstallService(flags);
    return { _tag: "disabled" };
  }

  if (process.platform === "win32") {
    // A scheduled task is a name, not a readable unit, so the sidecar written
    // at install time is the only evidence of which lifetime is in place.
    const record = readWindowsServiceRecord(flags);
    const running = daemonProcessIsRunning(flags);
    if (running && record !== null && record.lifetime === lifetime && record.host === host) {
      return { _tag: "unchanged", command: WINDOWS_TASK_NAME };
    }
    const hadPrevious = running || record !== null;
    // Reinstall: this replaces a leftover ONLOGON task and stops a detached
    // daemon from an earlier lifetime before starting the requested one.
    uninstallService(flags);
    return hadPrevious
      ? {
          _tag: "repaired",
          service: installService(flags, lifetime),
          previousCommand: record === null ? null : WINDOWS_TASK_NAME,
        }
      : { _tag: "installed", service: installService(flags, lifetime) };
  }

  const health = inspectDaemonService();
  const matches = (recordedLifetime: DaemonLifetime | null, recordedHost: string | null) =>
    recordedLifetime === lifetime && recordedHost === host;

  if (health._tag === "healthy" && matches(health.lifetime, health.host)) {
    return { _tag: "unchanged", command: health.command };
  }
  // Switch it back on, but keep the unit as-is: it already records the right
  // lifetime and host, so rewriting could only lose flags this call lacks.
  if (health._tag === "stopped" && matches(health.lifetime, health.host)) {
    startExistingService();
    return { _tag: "started", command: health.command };
  }
  if (health._tag === "stale") {
    uninstallService(flags);
    return {
      _tag: "repaired",
      service: installService(flags, lifetime),
      previousCommand: health.command,
    };
  }
  if (health._tag === "healthy" || health._tag === "stopped") {
    // Installed, but for a different lifetime or host. Replacing it is what
    // makes a settings change (or the very first launch after upgrading from
    // autostart) take effect.
    uninstallService(flags);
    return {
      _tag: "repaired",
      service: installService(flags, lifetime),
      previousCommand: health.command,
    };
  }
  return { _tag: "installed", service: installService(flags, lifetime) };
};

const SELF_RETIRE_CHECK_INTERVAL_MS = 5 * 60 * 1_000;

/**
 * Remove our own login service once the app that owns it is gone.
 *
 * Deleting an AppImage or a .app runs no uninstall hook, so this is the only
 * opportunity to clean up. The timer is unref'd: it must never be the reason
 * the process stays alive.
 */
const watchForUninstalledApp = (): void => {
  let state = initialSelfRetireState;
  const timer = setInterval(() => {
    const health = inspectDaemonService();
    // "absent" means someone already removed the unit; nothing left to retire.
    if (health._tag === "absent") return;
    const appPresent = health._tag !== "stale";
    const decision = nextSelfRetireState(state, appPresent);
    state = decision.state;
    if (!decision.retire) return;
    process.stderr.write(
      "Axle daemon: the app that installed this service no longer exists. Removing the service and exiting.\n",
    );
    try {
      uninstallService();
    } finally {
      clearInterval(timer);
      process.exit(0);
    }
  }, SELF_RETIRE_CHECK_INTERVAL_MS);
  timer.unref?.();
};

const daemonRunFlags = {
  ...sharedServerCommandFlags,
} as const;

const daemonRunCommand = Command.make("run", daemonRunFlags).pipe(
  Command.withDescription("Run the persistent Axle server daemon."),
  Command.withHandler((flags: CliServerFlags) =>
    Effect.sync(() => {
      process.env.AXLE_DAEMON = "1";
      if (!process.env.T3CODE_HOME && !process.env.AXLE_HOME && Option.isNone(flags.baseDir)) {
        process.env.T3CODE_HOME = DEFAULT_DAEMON_BASE_DIR;
      }
      process.env.AXLE_DESKTOP_BOOTSTRAP_TOKEN = ensureDesktopBootstrapToken(flags);
      Object.assign(
        process.env,
        packagedDaemonEnvironment({
          entryScript: process.argv[1],
          platform: process.platform,
          stateDir: NodePath.join(resolveBaseDir(flags), "userdata"),
          environment: process.env,
        }),
      );
      watchForUninstalledApp();
    }).pipe(
      Effect.andThen(
        runServerCommand(flags, {
          startupPresentation: "headless",
          forceAutoBootstrapProjectFromCwd: false,
        }),
      ),
    ),
  ),
);

const daemonInstallCommand = Command.make("install", daemonServiceFlags).pipe(
  Command.withDescription("Install and start the Axle daemon for the current user."),
  Command.withHandler((flags) =>
    Effect.sync(() => {
      process.stdout.write(
        `Installed Axle daemon: ${installService(flags, daemonLifetime(flags))}\n`,
      );
    }),
  ),
);

const daemonEnsureCommand = Command.make("ensure", daemonServiceFlags).pipe(
  Command.withDescription("Install or repair the Axle daemon for the requested lifetime and host."),
  Command.withHandler((flags) =>
    Effect.sync(() => {
      const outcome = ensureDaemonService(flags);
      switch (outcome._tag) {
        case "installed":
          process.stdout.write(`Installed Axle daemon: ${outcome.service}\n`);
          return;
        case "repaired":
          process.stdout.write(
            `Reinstalled Axle daemon (replacing ${outcome.previousCommand ?? "an unreadable entry"}): ${outcome.service}\n`,
          );
          return;
        case "started":
          process.stdout.write(`Started the existing Axle daemon: ${outcome.command}\n`);
          return;
        case "unchanged":
          process.stdout.write(`Axle daemon already running: ${outcome.command}\n`);
          return;
        case "disabled":
          process.stdout.write(
            "Axle daemon service removed: remote access ends when Axle quits.\n",
          );
          return;
      }
    }),
  ),
);

const daemonUninstallCommand = Command.make("uninstall", daemonServiceFlags).pipe(
  Command.withDescription("Stop and remove the Axle daemon user service."),
  Command.withHandler((flags) =>
    Effect.sync(() => {
      uninstallService(flags);
      process.stdout.write("Removed Axle daemon service.\n");
    }),
  ),
);

const daemonStatusCommand = Command.make("status", daemonServiceFlags).pipe(
  Command.withDescription("Show the persistent Axle daemon runtime state."),
  Command.withHandler((flags) =>
    Effect.sync(() => {
      const statePath = resolveStatePath(flags);
      if (!NodeFs.existsSync(statePath)) {
        process.stdout.write("Axle daemon is not running.\n");
        return;
      }
      try {
        const state = JSON.parse(NodeFs.readFileSync(statePath, "utf8")) as {
          readonly pid?: number;
          readonly origin?: string;
          readonly startedAt?: string;
        };
        const running = typeof state.pid === "number" && NodeProcessIsAlive(state.pid);
        process.stdout.write(`${JSON.stringify({ running, ...state }, null, 2)}\n`);
      } catch {
        process.stdout.write(`Axle daemon state is unreadable: ${statePath}\n`);
      }
    }),
  ),
);

const NodeProcessIsAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

export const daemonCommand = Command.make("daemon").pipe(
  Command.withDescription("Manage the persistent Axle desktop daemon."),
  Command.withSubcommands([
    daemonRunCommand,
    daemonInstallCommand,
    daemonEnsureCommand,
    daemonUninstallCommand,
    daemonStatusCommand,
  ]),
);
