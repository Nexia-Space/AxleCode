import { DesktopRemoteAccessLifetimeSchema } from "@axle/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as DesktopLifecycle from "../../app/DesktopLifecycle.ts";
import * as DesktopAppSettings from "../../settings/DesktopAppSettings.ts";
import * as IpcChannels from "../channels.ts";
import * as DesktopIpc from "../DesktopIpc.ts";

/**
 * How long remote access should stay available.
 *
 * The value lives in desktop settings and is applied by the startup path,
 * which installs (or removes) the background service before the window opens.
 * Changing it therefore needs a relaunch, the same way changing the network
 * exposure mode does: the backend the window is attached to has a different
 * owner afterwards.
 */
export const getRemoteAccessLifetime = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.GET_REMOTE_ACCESS_LIFETIME_CHANNEL,
  payload: Schema.Void,
  result: DesktopRemoteAccessLifetimeSchema,
  handler: Effect.fn("desktop.ipc.remoteAccess.getLifetime")(function* () {
    const settings = yield* DesktopAppSettings.DesktopAppSettings;
    const current = yield* settings.get;
    return current.remoteAccessLifetime;
  }),
});

export const setRemoteAccessLifetime = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.SET_REMOTE_ACCESS_LIFETIME_CHANNEL,
  payload: DesktopRemoteAccessLifetimeSchema,
  result: DesktopRemoteAccessLifetimeSchema,
  handler: Effect.fn("desktop.ipc.remoteAccess.setLifetime")(function* (lifetime) {
    const settings = yield* DesktopAppSettings.DesktopAppSettings;
    const lifecycle = yield* DesktopLifecycle.DesktopLifecycle;
    const change = yield* settings.setRemoteAccessLifetime(lifetime);
    if (change.changed) {
      yield* lifecycle.relaunch(`remoteAccessLifetime=${lifetime}`);
    }
    return change.settings.remoteAccessLifetime;
  }),
});
