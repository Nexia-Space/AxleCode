import {
  ArchiveIcon,
  ArchiveX,
  CloudIcon,
  LoaderIcon,
  PlusIcon,
  RefreshCwIcon,
  SmartphoneIcon,
  TriangleAlertIcon,
} from "lucide-react";
import { Link } from "@tanstack/react-router";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useAtomValue } from "@effect/atom-react";
import {
  defaultInstanceIdForDriver,
  type DesktopRemoteAccessLifetime,
  type DesktopUpdateChannel,
  PROVIDER_DISPLAY_NAMES,
  ProviderDriverKind,
  type ProviderInstanceConfig,
  type ProviderInstanceId,
  type ScopedThreadRef,
} from "@axle/contracts";
import type { ServerClientSessionRecord } from "../../environments/primary/auth";
import { scopeThreadRef } from "@axle/client-runtime/environment";
import { safeErrorLogAttributes } from "@axle/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  settlePromise,
  squashAtomCommandFailure,
} from "@axle/client-runtime/state/runtime";
import { DEFAULT_UNIFIED_SETTINGS } from "@axle/contracts/settings";
import { createModelSelection } from "@axle/shared/model";
import * as Arr from "effect/Array";
import * as Duration from "effect/Duration";
import * as Equal from "effect/Equal";
import * as Result from "effect/Result";
import * as AsyncResult from "effect/unstable/reactivity/AsyncResult";
import { APP_VERSION, HOSTED_APP_CHANNEL, HOSTED_APP_CHANNEL_LABEL } from "../../branding";
import {
  canCheckForUpdate,
  getDesktopUpdateButtonTooltip,
  getDesktopUpdateInstallConfirmationMessage,
  isDesktopUpdateButtonDisabled,
  resolveDesktopUpdateButtonAction,
} from "../../components/desktopUpdate.logic";
import { ProviderModelPicker } from "../chat/ProviderModelPicker";
import { TraitsPicker } from "../chat/TraitsPicker";
import { isElectron } from "../../env";
import { buildHostedChannelSelectionUrl, type HostedAppChannel } from "../../hostedPairing";
import { useTheme } from "../../hooks/useTheme";
import { usePrimarySettings, useUpdatePrimarySettings } from "../../hooks/useSettings";
import { useThreadActions } from "../../hooks/useThreadActions";
import { billingPlanTierFromId } from "../../entitlements/planCatalog";
import { cloudCopyLocked, cloudStorageLimitGb, runMachineLocked } from "../../entitlements/gates";
import {
  describeRunHoursStatus,
  formatRunHours,
  runHoursWarningLevel,
} from "../../entitlements/runHours";
import {
  resolvedBilling,
  resolvedEntitlements,
  useEntitlements,
} from "../../entitlements/useEntitlements";
import { useDesktopUpdateState } from "../../state/desktopUpdate";
import {
  desktopNetworkAccessStateAtom,
  refreshDesktopNetworkAccessState,
} from "../../state/desktopNetworkAccess";
import {
  getCustomModelOptionsByInstance,
  resolveAppModelSelectionState,
} from "../../modelSelection";
import {
  applyProviderInstanceSettings,
  deriveProviderInstanceEntries,
  sortProviderInstanceEntries,
} from "../../providerInstances";
import { ensureLocalApi, readLocalApi } from "../../localApi";
import {
  primaryServerObservabilityAtom,
  primaryServerProvidersAtom,
  serverEnvironment,
} from "../../state/server";
import { useEnvironmentHttpBaseUrl, usePrimaryEnvironment } from "../../state/environments";
import { useProjects } from "../../state/entities";
import { useArchivedThreadSnapshots } from "../../lib/archivedThreadsState";
import { formatRelativeTimeLabel, getRelativeTimeState } from "../../timestampFormat";
import { Button } from "../ui/button";
import { DraftInput } from "../ui/draft-input";
import { Radio, RadioGroup } from "../ui/radio-group";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { AddProviderInstanceDialog } from "./AddProviderInstanceDialog";
import {
  canOneClickUpdateProviderCandidate,
  collectProviderUpdateCandidates,
  hasOneClickUpdateProviderCandidate,
  isProviderUpdateActive,
  type ProviderUpdateCandidate,
} from "../ProviderUpdateLaunchNotification.logic";
import { ProviderInstanceCard } from "./ProviderInstanceCard";
import { DRIVER_OPTIONS, getDriverOption } from "./providerDriverMeta";
import {
  buildProviderInstanceUpdatePatch,
  formatDiagnosticsDescription,
  pairableAdvertisedEndpoints,
  pairingUnavailableReason,
} from "./SettingsPanels.logic";
import {
  SettingResetButton,
  SettingsPageContainer,
  SettingsRow,
  SettingsSection,
  useRelativeTimeTick,
} from "./settingsLayout";
import { ProjectFavicon } from "../ProjectFavicon";
import { useAtomCommand } from "../../state/use-atom-command";
import { ThemePreferenceControl } from "./ThemePreferenceControl";
import { MobilePairingDialog } from "./MobilePairingDialog";
import {
  listServerClientSessions,
  revokeServerClientSession,
} from "../../environments/primary/auth";

const TIMESTAMP_FORMAT_LABELS = {
  locale: "System default",
  "12-hour": "12-hour",
  "24-hour": "24-hour",
} as const;

const STREAMING_TEXT_ANIMATION_OPTIONS = [
  { value: "lift", label: "Fade + lift" },
  { value: "words", label: "Word dissolve" },
] as const;

const DEFAULT_DRIVER_KIND = ProviderDriverKind.make("axle");

function withoutProviderInstanceKey<V>(
  record: Readonly<Record<ProviderInstanceId, V>> | undefined,
  key: ProviderInstanceId,
): Record<ProviderInstanceId, V> {
  const next = { ...record } as Record<ProviderInstanceId, V>;
  delete next[key];
  return next;
}

function withoutProviderInstanceFavorites(
  favorites: ReadonlyArray<{ readonly provider: ProviderInstanceId; readonly model: string }>,
  instanceId: ProviderInstanceId,
) {
  return favorites.filter((favorite) => favorite.provider !== instanceId);
}

const PROVIDER_SETTINGS = DRIVER_OPTIONS.map((definition) => ({
  provider: definition.value,
}));

function ProviderLastChecked({ lastCheckedAt }: { lastCheckedAt: string | null }) {
  useRelativeTimeTick();
  const lastCheckedRelative = getRelativeTimeState(lastCheckedAt);

  if (lastCheckedRelative.status === "missing") {
    return null;
  }

  if (lastCheckedRelative.status === "invalid") {
    return <span className="text-[11px] text-muted-foreground/50">Checked unavailable</span>;
  }

  return (
    <span className="text-[11px] text-muted-foreground/60">
      {lastCheckedRelative.suffix ? (
        <>
          Checked <span className="font-mono tabular-nums">{lastCheckedRelative.value}</span>{" "}
          {lastCheckedRelative.suffix}
        </>
      ) : (
        <>Checked {lastCheckedRelative.value}</>
      )}
    </span>
  );
}

function AboutVersionTitle() {
  return (
    <span className="inline-flex items-center gap-2">
      <span>Version</span>
      <code className="text-[11px] font-medium text-muted-foreground">{APP_VERSION}</code>
    </span>
  );
}

function AboutVersionSection() {
  const updateState = useDesktopUpdateState();
  const [isChangingUpdateChannel, setIsChangingUpdateChannel] = useState(false);

  const hasDesktopBridge = typeof window !== "undefined" && Boolean(window.desktopBridge);
  const selectedUpdateChannel = updateState?.channel ?? "latest";
  const selectedHostedAppChannel = hasDesktopBridge ? null : HOSTED_APP_CHANNEL;

  const handleUpdateChannelChange = useCallback(
    (channel: DesktopUpdateChannel) => {
      const bridge = window.desktopBridge;
      if (
        !bridge ||
        typeof bridge.setUpdateChannel !== "function" ||
        channel === selectedUpdateChannel
      ) {
        return;
      }

      setIsChangingUpdateChannel(true);
      void bridge
        .setUpdateChannel(channel)
        .catch((error: unknown) => {
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title: "Could not change update track",
              description: "Axle couldn't change the update track. Try again later.",
            }),
          );
        })
        .finally(() => {
          setIsChangingUpdateChannel(false);
        });
    },
    [selectedUpdateChannel],
  );

  const handleButtonClick = useCallback(() => {
    const bridge = window.desktopBridge;
    if (!bridge) return;

    const action = updateState ? resolveDesktopUpdateButtonAction(updateState) : "none";

    if (action === "manual") {
      const url = updateState?.manualUpdateUrl;
      if (url && typeof bridge.openExternal === "function") {
        void bridge.openExternal(url);
      }
      return;
    }

    if (action === "download") {
      void bridge.downloadUpdate().catch((error: unknown) => {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: "Could not download update",
            description: "Axle couldn't download this update. Try again in a moment.",
          }),
        );
      });
      return;
    }

    if (action === "install") {
      const confirmed = window.confirm(
        getDesktopUpdateInstallConfirmationMessage(
          updateState ?? { availableVersion: null, downloadedVersion: null },
        ),
      );
      if (!confirmed) return;
      void bridge.installUpdate().catch((error: unknown) => {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: "Could not install update",
            description: "Axle couldn't install this update. Try again later.",
          }),
        );
      });
      return;
    }

    if (typeof bridge.checkForUpdate !== "function") return;
    void bridge
      .checkForUpdate()
      .then((result) => {
        if (!result.checked) {
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title: "Could not check for updates",
              description: "Axle couldn't check for an update right now. Try again later.",
            }),
          );
        }
      })
      .catch((error: unknown) => {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: "Could not check for updates",
            description: "Axle couldn't check for an update right now. Try again later.",
          }),
        );
      });
  }, [updateState]);

  const action = updateState ? resolveDesktopUpdateButtonAction(updateState) : "none";
  const buttonTooltip = updateState ? getDesktopUpdateButtonTooltip(updateState) : null;
  const buttonDisabled =
    action === "none"
      ? !canCheckForUpdate(updateState)
      : isDesktopUpdateButtonDisabled(updateState);

  const actionLabel: Record<string, string> = {
    download: "Download",
    install: "Install",
    manual: "Download",
  };
  const statusLabel: Record<string, string> = {
    checking: "Checking…",
    downloading: "Downloading…",
    "up-to-date": "Up to Date",
  };
  const buttonLabel =
    actionLabel[action] ?? statusLabel[updateState?.status ?? ""] ?? "Check for Updates";
  const description =
    action === "manual"
      ? "Download the latest version from axle.llc."
      : action === "download" || action === "install"
        ? "Update available."
        : "Current version of the application.";

  return (
    <>
      <SettingsRow
        title={<AboutVersionTitle />}
        description={description}
        control={
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  size="xs"
                  variant={action === "install" ? "default" : "outline"}
                  disabled={buttonDisabled}
                  onClick={handleButtonClick}
                >
                  {buttonLabel}
                </Button>
              }
            />
            {buttonTooltip ? <TooltipPopup>{buttonTooltip}</TooltipPopup> : null}
          </Tooltip>
        }
      />
      {hasDesktopBridge ? (
        <SettingsRow
          title="Update track"
          description="Stable follows full releases. Nightly follows the nightly desktop channel and can switch back to stable immediately."
          control={
            <Select
              value={selectedUpdateChannel}
              onValueChange={(value) => {
                handleUpdateChannelChange(value as DesktopUpdateChannel);
              }}
            >
              <SelectTrigger
                className="w-full sm:w-40"
                aria-label="Update track"
                disabled={isChangingUpdateChannel}
              >
                <SelectValue>
                  {selectedUpdateChannel === "nightly" ? "Nightly" : "Stable"}
                </SelectValue>
              </SelectTrigger>
              <SelectPopup align="end" alignItemWithTrigger={false}>
                <SelectItem hideIndicator value="latest">
                  Stable
                </SelectItem>
                <SelectItem hideIndicator value="nightly">
                  Nightly
                </SelectItem>
              </SelectPopup>
            </Select>
          }
        />
      ) : selectedHostedAppChannel ? (
        <SettingsRow
          title="Update track"
          description="Switches the hosted app release channel."
          control={
            <Select
              value={selectedHostedAppChannel}
              onValueChange={(value) => {
                if (value === selectedHostedAppChannel) return;
                window.location.assign(
                  buildHostedChannelSelectionUrl({ channel: value as HostedAppChannel }),
                );
              }}
            >
              <SelectTrigger className="w-full sm:w-40" aria-label="Update track">
                <SelectValue>{HOSTED_APP_CHANNEL_LABEL}</SelectValue>
              </SelectTrigger>
              <SelectPopup align="end" alignItemWithTrigger={false}>
                <SelectItem hideIndicator value="latest">
                  Latest
                </SelectItem>
                <SelectItem hideIndicator value="nightly">
                  Nightly
                </SelectItem>
              </SelectPopup>
            </Select>
          }
        />
      ) : null}
    </>
  );
}

export function useSettingsRestore(onRestored?: () => void) {
  const { theme, setTheme } = useTheme();
  const settings = usePrimarySettings();
  const updateSettings = useUpdatePrimarySettings();

  const isGitWritingModelDirty = !Equal.equals(
    settings.textGenerationModelSelection ?? null,
    DEFAULT_UNIFIED_SETTINGS.textGenerationModelSelection ?? null,
  );

  const changedSettingLabels = useMemo(
    () => [
      ...(theme !== "system" ? ["Theme"] : []),
      ...(settings.timestampFormat !== DEFAULT_UNIFIED_SETTINGS.timestampFormat
        ? ["Time format"]
        : []),
      ...(settings.sidebarThreadPreviewCount !== DEFAULT_UNIFIED_SETTINGS.sidebarThreadPreviewCount
        ? ["Visible threads"]
        : []),
      ...(settings.wordWrap !== DEFAULT_UNIFIED_SETTINGS.wordWrap ? ["Word wrap"] : []),
      ...(settings.diffIgnoreWhitespace !== DEFAULT_UNIFIED_SETTINGS.diffIgnoreWhitespace
        ? ["Diff whitespace changes"]
        : []),
      ...(settings.persistentBrowserProfileEnabled !==
      DEFAULT_UNIFIED_SETTINGS.persistentBrowserProfileEnabled
        ? ["Persistent browser profile"]
        : []),
      ...(settings.enableAssistantStreaming !== DEFAULT_UNIFIED_SETTINGS.enableAssistantStreaming
        ? ["Assistant output"]
        : []),
      ...(settings.streamingTextAnimation !== DEFAULT_UNIFIED_SETTINGS.streamingTextAnimation
        ? ["Streaming text animation"]
        : []),
      ...(Duration.toMillis(settings.automaticGitFetchInterval) !==
      Duration.toMillis(DEFAULT_UNIFIED_SETTINGS.automaticGitFetchInterval)
        ? ["Automatic Git fetch interval"]
        : []),
      ...(settings.addProjectBaseDirectory !== DEFAULT_UNIFIED_SETTINGS.addProjectBaseDirectory
        ? ["Add project base directory"]
        : []),

      ...(isGitWritingModelDirty ? ["Git writing model"] : []),
    ],
    [
      isGitWritingModelDirty,
      settings.addProjectBaseDirectory,
      settings.diffIgnoreWhitespace,
      settings.persistentBrowserProfileEnabled,
      settings.automaticGitFetchInterval,
      settings.enableAssistantStreaming,
      settings.streamingTextAnimation,
      settings.sidebarThreadPreviewCount,
      settings.timestampFormat,
      settings.wordWrap,
      theme,
    ],
  );

  const restoreDefaults = useCallback(async () => {
    if (changedSettingLabels.length === 0) return;
    const api = readLocalApi();
    const confirmed = await (api ?? ensureLocalApi()).dialogs.confirm(
      ["Restore default settings?", `This will reset: ${changedSettingLabels.join(", ")}.`].join(
        "\n",
      ),
    );
    if (!confirmed) return;

    setTheme("system");
    updateSettings({
      timestampFormat: DEFAULT_UNIFIED_SETTINGS.timestampFormat,
      wordWrap: DEFAULT_UNIFIED_SETTINGS.wordWrap,
      diffIgnoreWhitespace: DEFAULT_UNIFIED_SETTINGS.diffIgnoreWhitespace,
      persistentBrowserProfileEnabled:
        DEFAULT_UNIFIED_SETTINGS.persistentBrowserProfileEnabled,
      sidebarThreadPreviewCount: DEFAULT_UNIFIED_SETTINGS.sidebarThreadPreviewCount,
      enableAssistantStreaming: DEFAULT_UNIFIED_SETTINGS.enableAssistantStreaming,
      streamingTextAnimation: DEFAULT_UNIFIED_SETTINGS.streamingTextAnimation,
      automaticGitFetchInterval: DEFAULT_UNIFIED_SETTINGS.automaticGitFetchInterval,
      addProjectBaseDirectory: DEFAULT_UNIFIED_SETTINGS.addProjectBaseDirectory,
      textGenerationModelSelection: DEFAULT_UNIFIED_SETTINGS.textGenerationModelSelection,
    });
    onRestored?.();
  }, [changedSettingLabels, onRestored, setTheme, updateSettings]);

  return {
    changedSettingLabels,
    restoreDefaults,
  };
}

export function GeneralSettingsPanel() {
  const { theme, setTheme } = useTheme();
  const settings = usePrimarySettings();
  const updateSettings = useUpdatePrimarySettings();
  const observability = useAtomValue(primaryServerObservabilityAtom);
  const serverProviders = useAtomValue(primaryServerProvidersAtom);
  const diagnosticsDescription = formatDiagnosticsDescription({
    localTracingEnabled: observability?.localTracingEnabled ?? false,
    otlpTracesEnabled: observability?.otlpTracesEnabled ?? false,
    otlpTracesUrl: observability?.otlpTracesUrl,
    otlpMetricsEnabled: observability?.otlpMetricsEnabled ?? false,
    otlpMetricsUrl: observability?.otlpMetricsUrl,
  });

  const textGenerationModelSelection = resolveAppModelSelectionState(settings, serverProviders);
  const textGenInstanceId = textGenerationModelSelection.instanceId;
  const textGenModel = textGenerationModelSelection.model;
  const textGenModelOptions = textGenerationModelSelection.options;
  const gitModelInstanceEntries = sortProviderInstanceEntries(
    applyProviderInstanceSettings(deriveProviderInstanceEntries(serverProviders), settings),
  );
  const textGenInstanceEntry = gitModelInstanceEntries.find(
    (entry) => entry.instanceId === textGenInstanceId,
  );
  const textGenProvider: ProviderDriverKind =
    textGenInstanceEntry?.driverKind ?? DEFAULT_DRIVER_KIND;
  const gitModelOptionsByInstance = getCustomModelOptionsByInstance(
    settings,
    serverProviders,
    textGenInstanceId,
    textGenModel,
  );
  const isGitWritingModelDirty = !Equal.equals(
    settings.textGenerationModelSelection ?? null,
    DEFAULT_UNIFIED_SETTINGS.textGenerationModelSelection ?? null,
  );
  const pullRequestReviewModelSelection = resolveAppModelSelectionState(
    {
      ...settings,
      textGenerationModelSelection:
        settings.pullRequestReviewModelSelection ?? settings.textGenerationModelSelection,
    },
    serverProviders,
  );
  const pullRequestReviewModelOptions = getCustomModelOptionsByInstance(
    settings,
    serverProviders,
    pullRequestReviewModelSelection.instanceId,
    pullRequestReviewModelSelection.model,
  );
  const isPullRequestReviewModelDirty = settings.pullRequestReviewModelSelection !== null;
  const isPullRequestReviewFocusDirty =
    settings.pullRequestReviewFocus !== DEFAULT_UNIFIED_SETTINGS.pullRequestReviewFocus;
  const isPullRequestReviewEffortDirty =
    settings.pullRequestReviewEffort !== DEFAULT_UNIFIED_SETTINGS.pullRequestReviewEffort;

  return (
    <SettingsPageContainer title="General" description="Make Axle work the way you do.">
      <SettingsSection title="Workspace">
        <SettingsRow
          title="Theme"
          description="Choose how Axle looks across the app."
          resetAction={
            theme !== "system" ? (
              <SettingResetButton label="theme" onClick={() => setTheme("system")} />
            ) : null
          }
          control={<ThemePreferenceControl value={theme} onChange={setTheme} />}
        />

        {isElectron ? (
          <SettingsRow
            title="Persistent browser profile"
            description="Keep website sign-ins across Axle restarts and share them across browser tabs. Turn off for temporary sessions."
            resetAction={
              settings.persistentBrowserProfileEnabled !==
              DEFAULT_UNIFIED_SETTINGS.persistentBrowserProfileEnabled ? (
                <SettingResetButton
                  label="persistent browser profile"
                  onClick={() =>
                    updateSettings({
                      persistentBrowserProfileEnabled:
                        DEFAULT_UNIFIED_SETTINGS.persistentBrowserProfileEnabled,
                    })
                  }
                />
              ) : null
            }
            control={
              <Switch
                checked={settings.persistentBrowserProfileEnabled}
                onCheckedChange={(checked) =>
                  updateSettings({ persistentBrowserProfileEnabled: Boolean(checked) })
                }
                aria-label="Persistent browser profile"
              />
            }
          />
        ) : null}

        <SettingsRow
          title="Focus mode"
          description="Dim working and inactive threads so completed work stays easy to scan."
          resetAction={
            settings.focusMode !== DEFAULT_UNIFIED_SETTINGS.focusMode ? (
              <SettingResetButton
                label="focus mode"
                onClick={() => updateSettings({ focusMode: DEFAULT_UNIFIED_SETTINGS.focusMode })}
              />
            ) : null
          }
          control={
            <Switch
              checked={settings.focusMode}
              onCheckedChange={(checked) => updateSettings({ focusMode: Boolean(checked) })}
              aria-label="Focus Mode"
            />
          }
        />

        <SettingsRow
          title="Time format"
          description="System default follows your browser or OS clock preference."
          resetAction={
            settings.timestampFormat !== DEFAULT_UNIFIED_SETTINGS.timestampFormat ? (
              <SettingResetButton
                label="time format"
                onClick={() =>
                  updateSettings({
                    timestampFormat: DEFAULT_UNIFIED_SETTINGS.timestampFormat,
                  })
                }
              />
            ) : null
          }
          control={
            <Select
              value={settings.timestampFormat}
              onValueChange={(value) => {
                if (value === "locale" || value === "12-hour" || value === "24-hour") {
                  updateSettings({ timestampFormat: value });
                }
              }}
            >
              <SelectTrigger className="w-full sm:w-40" aria-label="Timestamp format">
                <SelectValue>{TIMESTAMP_FORMAT_LABELS[settings.timestampFormat]}</SelectValue>
              </SelectTrigger>
              <SelectPopup align="end" alignItemWithTrigger={false}>
                <SelectItem hideIndicator value="locale">
                  {TIMESTAMP_FORMAT_LABELS.locale}
                </SelectItem>
                <SelectItem hideIndicator value="12-hour">
                  {TIMESTAMP_FORMAT_LABELS["12-hour"]}
                </SelectItem>
                <SelectItem hideIndicator value="24-hour">
                  {TIMESTAMP_FORMAT_LABELS["24-hour"]}
                </SelectItem>
              </SelectPopup>
            </Select>
          }
        />

        <SettingsRow
          title="Word wrap"
          description="Wrap long lines in code blocks, tables, diffs, and file previews by default."
          resetAction={
            settings.wordWrap !== DEFAULT_UNIFIED_SETTINGS.wordWrap ? (
              <SettingResetButton
                label="word wrapping"
                onClick={() =>
                  updateSettings({
                    wordWrap: DEFAULT_UNIFIED_SETTINGS.wordWrap,
                  })
                }
              />
            ) : null
          }
          control={
            <Switch
              checked={settings.wordWrap}
              onCheckedChange={(checked) => updateSettings({ wordWrap: Boolean(checked) })}
              aria-label="Wrap code, tables, diffs, and file previews by default"
            />
          }
        />

        <SettingsRow
          title="Hide whitespace changes"
          description="Set whether the diff panel ignores whitespace-only edits by default."
          resetAction={
            settings.diffIgnoreWhitespace !== DEFAULT_UNIFIED_SETTINGS.diffIgnoreWhitespace ? (
              <SettingResetButton
                label="diff whitespace changes"
                onClick={() =>
                  updateSettings({
                    diffIgnoreWhitespace: DEFAULT_UNIFIED_SETTINGS.diffIgnoreWhitespace,
                  })
                }
              />
            ) : null
          }
          control={
            <Switch
              checked={settings.diffIgnoreWhitespace}
              onCheckedChange={(checked) =>
                updateSettings({ diffIgnoreWhitespace: Boolean(checked) })
              }
              aria-label="Hide whitespace changes by default"
            />
          }
        />

        <SettingsRow
          title="Assistant output"
          description="Show token-by-token output while a response is in progress."
          resetAction={
            settings.enableAssistantStreaming !==
            DEFAULT_UNIFIED_SETTINGS.enableAssistantStreaming ? (
              <SettingResetButton
                label="assistant output"
                onClick={() =>
                  updateSettings({
                    enableAssistantStreaming: DEFAULT_UNIFIED_SETTINGS.enableAssistantStreaming,
                  })
                }
              />
            ) : null
          }
          control={
            <Switch
              checked={settings.enableAssistantStreaming}
              onCheckedChange={(checked) =>
                updateSettings({ enableAssistantStreaming: Boolean(checked) })
              }
              aria-label="Stream assistant messages"
            />
          }
        />

        <SettingsRow
          title="Streaming text animation"
          description="Choose how newly streamed words appear while existing text stays stable."
          resetAction={
            settings.streamingTextAnimation !== DEFAULT_UNIFIED_SETTINGS.streamingTextAnimation ? (
              <SettingResetButton
                label="streaming text animation"
                onClick={() =>
                  updateSettings({
                    streamingTextAnimation: DEFAULT_UNIFIED_SETTINGS.streamingTextAnimation,
                  })
                }
              />
            ) : null
          }
          control={
            <Select
              value={settings.streamingTextAnimation}
              onValueChange={(value) => {
                if (value === "lift" || value === "words") {
                  updateSettings({ streamingTextAnimation: value });
                }
              }}
            >
              <SelectTrigger className="w-full sm:w-44" aria-label="Streaming text animation">
                <SelectValue>
                  {STREAMING_TEXT_ANIMATION_OPTIONS.find(
                    (option) => option.value === settings.streamingTextAnimation,
                  )?.label ?? "Fade + lift"}
                </SelectValue>
              </SelectTrigger>
              <SelectPopup align="end" alignItemWithTrigger={false}>
                {STREAMING_TEXT_ANIMATION_OPTIONS.map((option) => (
                  <SelectItem hideIndicator key={option.value} value={option.value}>
                    {option.label}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          }
        />

        <SettingsRow
          title="Add project starts in"
          description='Leave empty to use "~/" when the Add Project browser opens.'
          resetAction={
            settings.addProjectBaseDirectory !==
            DEFAULT_UNIFIED_SETTINGS.addProjectBaseDirectory ? (
              <SettingResetButton
                label="add project base directory"
                onClick={() =>
                  updateSettings({
                    addProjectBaseDirectory: DEFAULT_UNIFIED_SETTINGS.addProjectBaseDirectory,
                  })
                }
              />
            ) : null
          }
          control={
            <DraftInput
              className="w-full sm:w-72"
              value={settings.addProjectBaseDirectory}
              onCommit={(next) => updateSettings({ addProjectBaseDirectory: next })}
              placeholder="~/"
              spellCheck={false}
              aria-label="Add project base directory"
            />
          }
        />

        <SettingsRow
          title="Text generation model"
          description="Configure the model used for generated commit messages, PR titles, and similar Git text."
          resetAction={
            isGitWritingModelDirty ? (
              <SettingResetButton
                label="text generation model"
                onClick={() =>
                  updateSettings({
                    textGenerationModelSelection:
                      DEFAULT_UNIFIED_SETTINGS.textGenerationModelSelection,
                  })
                }
              />
            ) : null
          }
          control={
            <div className="flex flex-wrap items-center justify-end gap-1.5">
              <ProviderModelPicker
                activeInstanceId={textGenInstanceId}
                model={textGenModel}
                lockedProvider={null}
                instanceEntries={gitModelInstanceEntries}
                modelOptionsByInstance={gitModelOptionsByInstance}
                triggerVariant="outline"
                triggerClassName="min-w-0 max-w-none shrink-0 text-foreground/90 hover:text-foreground"
                onInstanceModelChange={(instanceId, model) => {
                  updateSettings({
                    textGenerationModelSelection: resolveAppModelSelectionState(
                      {
                        ...settings,
                        textGenerationModelSelection: createModelSelection(instanceId, model),
                      },
                      serverProviders,
                    ),
                  });
                }}
              />
              <TraitsPicker
                provider={textGenProvider}
                models={
                  // Use the exact instance's models (rather than the
                  // first-kind-match) so a custom text-gen instance like
                  // `codex_personal` gets its own model list, not the
                  // default Codex one.
                  textGenInstanceEntry?.models ?? []
                }
                model={textGenModel}
                prompt=""
                onPromptChange={() => {}}
                modelOptions={textGenModelOptions}
                allowPromptInjectedEffort={false}
                triggerVariant="outline"
                triggerClassName="min-w-0 max-w-none shrink-0 text-foreground/90 hover:text-foreground"
                onModelOptionsChange={(nextOptions) => {
                  updateSettings({
                    textGenerationModelSelection: resolveAppModelSelectionState(
                      {
                        ...settings,
                        textGenerationModelSelection: createModelSelection(
                          textGenInstanceId,
                          textGenModel,
                          nextOptions,
                        ),
                      },
                      serverProviders,
                    ),
                  });
                }}
              />
            </div>
          }
        />
      </SettingsSection>

      <SettingsSection title="Pull request reviews">
        <SettingsRow
          title="Review model"
          description="Choose the model for background pull request reviews. Defaults to the text generation model."
          resetAction={
            isPullRequestReviewModelDirty ? (
              <SettingResetButton
                label="pull request review model"
                onClick={() => updateSettings({ pullRequestReviewModelSelection: null })}
              />
            ) : null
          }
          control={
            <ProviderModelPicker
              activeInstanceId={pullRequestReviewModelSelection.instanceId}
              model={pullRequestReviewModelSelection.model}
              lockedProvider={null}
              instanceEntries={gitModelInstanceEntries}
              modelOptionsByInstance={pullRequestReviewModelOptions}
              triggerVariant="outline"
              triggerClassName="min-w-0 max-w-none shrink-0 text-foreground/90 hover:text-foreground"
              onInstanceModelChange={(instanceId, model) => {
                updateSettings({
                  pullRequestReviewModelSelection: resolveAppModelSelectionState(
                    {
                      ...settings,
                      textGenerationModelSelection: createModelSelection(instanceId, model),
                    },
                    serverProviders,
                  ),
                });
              }}
            />
          }
        />

        <SettingsRow
          title="Review focus"
          description="Limit findings to security, all actionable bugs, critical issues, or simple bugs."
          resetAction={
            isPullRequestReviewFocusDirty ? (
              <SettingResetButton
                label="pull request review focus"
                onClick={() =>
                  updateSettings({
                    pullRequestReviewFocus: DEFAULT_UNIFIED_SETTINGS.pullRequestReviewFocus,
                  })
                }
              />
            ) : null
          }
          control={
            <Select
              value={settings.pullRequestReviewFocus}
              onValueChange={(value) => {
                if (
                  value === "security" ||
                  value === "all" ||
                  value === "critical" ||
                  value === "simple"
                ) {
                  updateSettings({ pullRequestReviewFocus: value });
                }
              }}
            >
              <SelectTrigger className="w-full sm:w-48" aria-label="Pull request review focus">
                <SelectValue />
              </SelectTrigger>
              <SelectPopup align="end" alignItemWithTrigger={false}>
                <SelectItem hideIndicator value="security">
                  Security only
                </SelectItem>
                <SelectItem hideIndicator value="all">
                  All actionable bugs
                </SelectItem>
                <SelectItem hideIndicator value="critical">
                  Critical issues
                </SelectItem>
                <SelectItem hideIndicator value="simple">
                  Simple bugs
                </SelectItem>
              </SelectPopup>
            </Select>
          }
        />

        <SettingsRow
          title="Review effort"
          description="Quick prioritizes high-confidence issues; deep examines edge cases and regressions."
          resetAction={
            isPullRequestReviewEffortDirty ? (
              <SettingResetButton
                label="pull request review effort"
                onClick={() =>
                  updateSettings({
                    pullRequestReviewEffort: DEFAULT_UNIFIED_SETTINGS.pullRequestReviewEffort,
                  })
                }
              />
            ) : null
          }
          control={
            <Select
              value={settings.pullRequestReviewEffort}
              onValueChange={(value) => {
                if (value === "quick" || value === "thorough" || value === "deep") {
                  updateSettings({ pullRequestReviewEffort: value });
                }
              }}
            >
              <SelectTrigger className="w-full sm:w-48" aria-label="Pull request review effort">
                <SelectValue />
              </SelectTrigger>
              <SelectPopup align="end" alignItemWithTrigger={false}>
                <SelectItem hideIndicator value="quick">
                  Quick
                </SelectItem>
                <SelectItem hideIndicator value="thorough">
                  Thorough
                </SelectItem>
                <SelectItem hideIndicator value="deep">
                  Deep
                </SelectItem>
              </SelectPopup>
            </Select>
          }
        />
      </SettingsSection>

      <SettingsSection title="About">
        {isElectron || HOSTED_APP_CHANNEL ? (
          <AboutVersionSection />
        ) : (
          <SettingsRow
            title={<AboutVersionTitle />}
            description="Current version of the application."
          />
        )}
        <SettingsRow
          title="Diagnostics"
          description={diagnosticsDescription}
          control={
            <Button render={<Link to="/settings/diagnostics" />} size="xs" variant="outline">
              View diagnostics
            </Button>
          }
        />
      </SettingsSection>
    </SettingsPageContainer>
  );
}

export function RemoteAccessSettingsPanel() {
  return (
    <SettingsPageContainer
      title="Remote access"
      description="Connect Axle Mobile to this desktop and work from anywhere on your local network."
    >
      {isElectron ? (
        <>
          <RemoteAccessSettingsSection />
          <ConnectedDevicesSection />
        </>
      ) : (
        <SettingsSection title="Desktop required">
          <SettingsRow
            title="Connect Axle Mobile"
            description="Remote access is available from the Axle desktop app, where your threads, files, terminals, and providers are running."
          />
        </SettingsSection>
      )}
    </SettingsPageContainer>
  );
}

function ConnectedDevicesSection() {
  const [sessions, setSessions] = useState<ReadonlyArray<ServerClientSessionRecord>>([]);
  const [loading, setLoading] = useState(true);
  const [revokingSessionId, setRevokingSessionId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      setSessions(await listServerClientSessions());
    } catch {
      setError("Axle couldn't load connected devices. Try again shortly.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const revoke = useCallback(
    async (session: ServerClientSessionRecord) => {
      if (session.current || revokingSessionId !== null) return;
      setRevokingSessionId(session.sessionId);
      setError(null);
      try {
        await revokeServerClientSession(session.sessionId);
        setSessions((current) => current.filter((item) => item.sessionId !== session.sessionId));
      } catch {
        setError("Axle couldn't revoke that device session. Try again.");
      } finally {
        setRevokingSessionId(null);
      }
    },
    [revokingSessionId],
  );

  return (
    <SettingsSection
      title="Connected devices"
      headerAction={
        <Button size="xs" variant="outline" onClick={() => void refresh()} disabled={loading}>
          <RefreshCwIcon className={loading ? "animate-spin" : undefined} />
          Refresh
        </Button>
      }
    >
      {error ? <p className="px-4 py-3 text-xs text-destructive">{error}</p> : null}
      {loading && sessions.length === 0 ? (
        <div className="flex items-center gap-2 px-4 py-5 text-sm text-muted-foreground">
          <LoaderIcon className="size-4 animate-spin" />
          Loading connected devices…
        </div>
      ) : sessions.length === 0 ? (
        <p className="px-4 py-5 text-sm text-muted-foreground">No connected devices yet.</p>
      ) : (
        <div className="divide-y divide-border/60">
          {sessions.map((session) => {
            const label = session.client.label ?? `${session.client.deviceType} device`;
            const activity = session.lastConnectedAt ?? session.issuedAt;
            return (
              <div
                key={session.sessionId}
                className="flex flex-col gap-3 px-4 py-4 sm:flex-row sm:items-center sm:justify-between"
              >
                <div className="flex min-w-0 items-center gap-3">
                  <div className="flex size-9 shrink-0 items-center justify-center rounded-lg border border-border bg-muted/30">
                    <SmartphoneIcon className="size-4 text-muted-foreground" />
                  </div>
                  <div className="min-w-0">
                    <p className="truncate text-sm font-medium text-foreground">
                      {label}
                      {session.current ? " · This device" : ""}
                    </p>
                    <p className="truncate text-xs text-muted-foreground">
                      {session.client.os ?? "Unknown OS"} ·{" "}
                      {session.connected ? "Connected" : "Last active"}{" "}
                      {formatRelativeTimeLabel(activity)}
                    </p>
                  </div>
                </div>
                <Button
                  size="xs"
                  variant="outline"
                  disabled={session.current || revokingSessionId !== null}
                  onClick={() => void revoke(session)}
                >
                  {revokingSessionId === session.sessionId ? (
                    <LoaderIcon className="animate-spin" />
                  ) : null}
                  {session.current ? "Current device" : "Revoke"}
                </Button>
              </div>
            );
          })}
        </div>
      )}
    </SettingsSection>
  );
}

const REMOTE_ACCESS_LIFETIME_OPTIONS: ReadonlyArray<{
  readonly value: DesktopRemoteAccessLifetime;
  readonly label: string;
  readonly description: string;
}> = [
  {
    value: "until-shutdown",
    label: "Until shutdown",
    description: "Stops when you shut down this laptop. Starts again when Axle opens.",
  },
  {
    value: "always-on",
    label: "Always on",
    description: "Starts as soon as this laptop turns on, even before Axle opens.",
  },
  {
    value: "while-open",
    label: "While Axle is open",
    description: "Stops when you quit Axle. Starts again when Axle opens.",
  },
];

function RemoteAccessSettingsSection() {
  const networkAccess = useAtomValue(desktopNetworkAccessStateAtom);
  const entitlementSnapshot = useEntitlements();
  const entitlements = resolvedEntitlements(entitlementSnapshot);
  const billing = resolvedBilling(entitlementSnapshot);
  const runHours = billing?.runHours ?? null;
  const planTier = billingPlanTierFromId(entitlements?.planId ?? null);
  const planLabel =
    planTier === "pro"
      ? "Pro"
      : planTier === "free"
        ? "Free"
        : entitlementSnapshot.status === "loading"
          ? "Checking plan…"
          : "Plan unavailable";
  const storageLimit = cloudStorageLimitGb(entitlements);
  const copyLocked = cloudCopyLocked(entitlements);
  const runLocked = runMachineLocked(entitlements);
  const warningLevel = runHours === null ? "normal" : runHoursWarningLevel(runHours);
  const [isChangingMode, setIsChangingMode] = useState(false);
  const [isChangingTailscale, setIsChangingTailscale] = useState(false);
  const [isMobilePairingOpen, setIsMobilePairingOpen] = useState(false);
  const [lifetime, setLifetime] = useState<DesktopRemoteAccessLifetime | null>(null);
  const [isChangingLifetime, setIsChangingLifetime] = useState(false);
  const primaryEnvironment = usePrimaryEnvironment();
  const primaryHttpBaseUrl = useEnvironmentHttpBaseUrl(primaryEnvironment?.environmentId ?? null);
  const snapshot = AsyncResult.getOrElse(networkAccess, () => null);
  const exposure = snapshot?.serverExposureState ?? null;
  const isNetworkAccessible = exposure?.mode === "network-accessible";
  const advertisedEndpoints = snapshot?.advertisedEndpoints ?? [];
  const pairableEndpoints = useMemo(
    () => pairableAdvertisedEndpoints(advertisedEndpoints),
    [advertisedEndpoints],
  );
  const tailscaleEndpoint = useMemo(
    () => advertisedEndpoints.find((endpoint) => endpoint.provider.id === "tailscale") ?? null,
    [advertisedEndpoints],
  );

  const handleModeChange = useCallback(
    (nextEnabled: boolean) => {
      const bridge = typeof window === "undefined" ? undefined : window.desktopBridge;
      if (!bridge || exposure === null || isChangingMode) {
        return;
      }
      if (nextEnabled === isNetworkAccessible) {
        return;
      }
      const confirmed = window.confirm(
        nextEnabled
          ? "Turn on remote access? Axle will restart and this server will also be reachable from your local network."
          : "Turn off remote access? Axle will restart and this server will only be reachable from this computer.",
      );
      if (!confirmed) {
        return;
      }
      setIsChangingMode(true);
      void bridge
        .setServerExposureMode(nextEnabled ? "network-accessible" : "local-only")
        .then(() => {
          refreshDesktopNetworkAccessState();
          toastManager.add(
            stackedThreadToast({
              type: "info",
              title: nextEnabled ? "Remote access is on" : "Remote access is off",
              description: "Axle is restarting to apply the new network mode.",
            }),
          );
        })
        .catch(() => {
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title: "Could not change remote access",
              description: "Axle couldn't update the network mode. Try again.",
            }),
          );
        })
        .finally(() => {
          setIsChangingMode(false);
        });
    },
    [exposure, isChangingMode, isNetworkAccessible],
  );

  const handleTailscaleChange = useCallback(
    (nextEnabled: boolean) => {
      const bridge = typeof window === "undefined" ? undefined : window.desktopBridge;
      if (!bridge || exposure === null || isChangingTailscale) {
        return;
      }
      if (nextEnabled === exposure.tailscaleServeEnabled) {
        return;
      }
      const confirmed = window.confirm(
        nextEnabled
          ? "Share this server over Tailscale? Axle will restart and run Tailscale Serve."
          : "Stop sharing over Tailscale? Axle will restart and remove Tailscale Serve.",
      );
      if (!confirmed) {
        return;
      }
      setIsChangingTailscale(true);
      void bridge
        .setTailscaleServeEnabled({ enabled: nextEnabled })
        .then(() => {
          refreshDesktopNetworkAccessState();
          toastManager.add(
            stackedThreadToast({
              type: "info",
              title: nextEnabled ? "Tailscale sharing is on" : "Tailscale sharing is off",
              description: "Axle is restarting to apply the change.",
            }),
          );
        })
        .catch(() => {
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title: "Could not change Tailscale sharing",
              description: "Axle couldn't update Tailscale Serve. Check that Tailscale is running.",
            }),
          );
        })
        .finally(() => {
          setIsChangingTailscale(false);
        });
    },
    [exposure, isChangingTailscale],
  );

  useEffect(() => {
    const bridge = typeof window === "undefined" ? undefined : window.desktopBridge;
    const pending = bridge?.getRemoteAccessLifetime?.();
    if (!pending) return;
    let cancelled = false;
    void pending
      .then((value) => {
        if (!cancelled) setLifetime(value);
      })
      .catch(() => {
        if (!cancelled) setLifetime("until-shutdown");
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const handleLifetimeChange = useCallback(
    (nextLifetime: DesktopRemoteAccessLifetime) => {
      const bridge = typeof window === "undefined" ? undefined : window.desktopBridge;
      if (!bridge || lifetime === null || isChangingLifetime || nextLifetime === lifetime) {
        return;
      }
      setIsChangingLifetime(true);
      void bridge
        .setRemoteAccessLifetime(nextLifetime)
        .then((applied) => {
          setLifetime(applied);
          toastManager.add(
            stackedThreadToast({
              type: "info",
              title: "Connection lifetime updated",
              description: "Axle is restarting to apply the new lifetime.",
            }),
          );
        })
        .catch(() => {
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title: "Could not change connection lifetime",
              description: "Axle couldn't save the new lifetime. Try again.",
            }),
          );
        })
        .finally(() => {
          setIsChangingLifetime(false);
        });
    },
    [isChangingLifetime, lifetime],
  );

  const endpointDescription =
    exposure === null
      ? "Checking this computer's network settings..."
      : isNetworkAccessible
        ? (exposure.endpointUrl ?? "Reachable from other devices on your local network.")
        : "This server is only reachable from this computer.";

  return (
    <>
      <SettingsSection title="Remote access">
        <SettingsRow
          title="Share on local network"
          description={endpointDescription}
          control={
            <Switch
              checked={isNetworkAccessible}
              disabled={exposure === null || isChangingMode}
              onCheckedChange={(checked) => handleModeChange(Boolean(checked))}
              aria-label="Share on local network"
            />
          }
        />
        <SettingsRow
          title="Share over Tailscale"
          // The toggle only records intent. Report the endpoint the provider
          // actually resolved, so a missing Tailscale install or unconfigured
          // Serve reads as unavailable instead of as a working address.
          description={
            exposure?.tailscaleServeEnabled === true
              ? tailscaleEndpoint?.status === "available"
                ? `Reachable on your tailnet at ${tailscaleEndpoint.httpBaseUrl}`
                : (tailscaleEndpoint?.description ??
                  `Tailscale Serve is on (port ${exposure.tailscaleServePort}), but no tailnet address is available yet. Check that Tailscale is installed and connected.`)
              : "Serve this server to other devices on your tailnet with Tailscale."
          }
          control={
            <Switch
              checked={exposure?.tailscaleServeEnabled ?? false}
              disabled={exposure === null || isChangingTailscale}
              onCheckedChange={(checked) => handleTailscaleChange(Boolean(checked))}
              aria-label="Share over Tailscale"
            />
          }
        />
        <SettingsRow
          title="Connect mobile device"
          description="Pair Axle Mobile with this desktop to access the same threads, files, terminals, and providers."
          control={
            <Button
              size="sm"
              variant="outline"
              disabled={exposure === null}
              onClick={() => setIsMobilePairingOpen(true)}
            >
              <SmartphoneIcon />
              Show QR code
            </Button>
          }
        />
      </SettingsSection>
      <SettingsSection title="Connection lifetime">
        <div className="py-5">
          <p className="mb-4 max-w-prose text-[13px] leading-5 text-muted-foreground">
            How long remote access stays available after you close Axle.
          </p>
          <RadioGroup
            value={lifetime}
            disabled={lifetime === null || isChangingLifetime}
            onValueChange={(value) => {
              if (typeof value === "string") {
                handleLifetimeChange(value as DesktopRemoteAccessLifetime);
              }
            }}
            aria-label="Connection lifetime"
          >
            {REMOTE_ACCESS_LIFETIME_OPTIONS.map((option) => (
              <label
                key={option.value}
                className="flex cursor-pointer items-start gap-3 rounded-lg border border-border/60 bg-card/40 px-3 py-2.5 transition-colors hover:bg-accent/40 data-disabled:cursor-not-allowed data-disabled:opacity-64"
                data-disabled={lifetime === null || isChangingLifetime ? "" : undefined}
              >
                <Radio value={option.value} className="mt-0.5" />
                <span className="min-w-0">
                  <span className="block text-sm font-medium text-foreground">{option.label}</span>
                  <span className="block text-[13px] leading-5 text-muted-foreground">
                    {option.description}
                  </span>
                </span>
              </label>
            ))}
          </RadioGroup>
        </div>
      </SettingsSection>
      <SettingsSection
        title="Axle Cloud"
        icon={<CloudIcon />}
        headerAction={
          <Button size="xs" variant="outline" render={<Link to="/settings/billing" />}>
            Billing
          </Button>
        }
      >
        <div className="space-y-3 py-5">
          <p className="max-w-prose text-[13px] leading-5 text-muted-foreground">
            PWA access works from any network while this laptop is on. Pro keeps a cloud copy of
            sessions and files so you can connect while this laptop is off.
          </p>
          <div className="grid gap-2 text-xs sm:grid-cols-3">
            <div className="rounded-lg border border-border/60 bg-card/40 px-3 py-2">
              <span className="block text-[11px] text-muted-foreground">Plan</span>
              <span className="mt-0.5 block text-sm font-medium text-foreground">{planLabel}</span>
            </div>
            <div className="rounded-lg border border-border/60 bg-card/40 px-3 py-2">
              <span className="block text-[11px] text-muted-foreground">Cloud copy</span>
              <span className="mt-0.5 block text-sm font-medium text-foreground">
                {entitlements === null ? "Checking…" : copyLocked ? "Pro only" : "On"}
              </span>
            </div>
            <div className="rounded-lg border border-border/60 bg-card/40 px-3 py-2">
              <span className="block text-[11px] text-muted-foreground">Cloud storage</span>
              <span className="mt-0.5 block text-sm font-medium text-foreground">
                {storageLimit === null
                  ? "Checking…"
                  : storageLimit > 0
                    ? `${storageLimit} GB`
                    : "None"}
              </span>
            </div>
          </div>
          {runLocked ? (
            <p className="text-xs leading-5 text-muted-foreground">
              <span className="font-medium text-foreground">Cloud run machine:</span> included with
              Pro — 60 run hours every month for installs, dev servers, and builds, plus paid extra
              hours.
            </p>
          ) : runHours !== null ? (
            <div
              className={
                warningLevel === "exhausted"
                  ? "rounded-lg border border-destructive/40 bg-destructive/5 px-3 py-2.5"
                  : warningLevel === "warning"
                    ? "rounded-lg border border-warning/40 bg-warning/5 px-3 py-2.5"
                    : "rounded-lg border border-border/60 bg-card/40 px-3 py-2.5"
              }
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <p className="text-xs font-medium text-foreground">Cloud run machine</p>
                  <p className="text-[11px] text-muted-foreground">
                    {describeRunHoursStatus(runHours)}
                  </p>
                </div>
                <span className="text-sm font-semibold tabular-nums text-foreground">
                  {formatRunHours(runHours.remainingHours)} h left
                </span>
              </div>
              {warningLevel !== "normal" ? (
                <div
                  className={
                    warningLevel === "exhausted"
                      ? "mt-2 flex items-start gap-1.5 text-[11px] leading-4 text-destructive-foreground"
                      : "mt-2 flex items-start gap-1.5 text-[11px] leading-4 text-warning-foreground"
                  }
                >
                  <TriangleAlertIcon className="mt-0.5 size-3 shrink-0" />
                  <span>
                    {warningLevel === "exhausted"
                      ? "Run hours exhausted. Buy extra hours or wait for the monthly reset."
                      : "At least 80% of run hours used. Consider topping up."}
                  </span>
                </div>
              ) : null}
            </div>
          ) : (
            <p className="text-xs leading-5 text-muted-foreground">
              {entitlementSnapshot.status === "loading"
                ? "Checking your run hours…"
                : "Cloud run machines are included with Pro — 60 run hours per month plus paid extra hours."}
            </p>
          )}
        </div>
      </SettingsSection>
      <MobilePairingDialog
        open={isMobilePairingOpen}
        onOpenChange={setIsMobilePairingOpen}
        endpoints={pairableEndpoints}
        fallbackEndpointUrl={exposure?.endpointUrl ?? primaryHttpBaseUrl}
        unavailableReason={pairingUnavailableReason(advertisedEndpoints)}
      />
    </>
  );
}

export function ProviderSettingsPanel() {
  const settings = usePrimarySettings();
  const updateSettings = useUpdatePrimarySettings();
  const serverProviders = useAtomValue(primaryServerProvidersAtom);
  const primaryEnvironment = usePrimaryEnvironment();
  const refreshServerProviders = useAtomCommand(serverEnvironment.refreshProviders, {
    reportFailure: false,
  });
  const updateProvider = useAtomCommand(serverEnvironment.updateProvider, {
    reportFailure: false,
  });
  const [isRefreshingProviders, setIsRefreshingProviders] = useState(false);
  const [isAddInstanceDialogOpen, setIsAddInstanceDialogOpen] = useState(false);
  const [updatingProviderDrivers, setUpdatingProviderDrivers] = useState<
    ReadonlySet<ProviderDriverKind>
  >(() => new Set());
  const [openInstanceDetails, setOpenInstanceDetails] = useState<Record<string, boolean>>({});
  const refreshingRef = useRef(false);

  const providerUpdateCandidates = useMemo(
    () => collectProviderUpdateCandidates(serverProviders),
    [serverProviders],
  );
  const providerUpdateCandidateByInstanceId = useMemo(
    () => new Map(providerUpdateCandidates.map((candidate) => [candidate.instanceId, candidate])),
    [providerUpdateCandidates],
  );
  const visibleProviderSettings = PROVIDER_SETTINGS.filter(
    (providerSettings) =>
      providerSettings.provider !== "cursor" ||
      serverProviders.some(
        (provider) =>
          provider.instanceId === defaultInstanceIdForDriver(ProviderDriverKind.make("cursor")),
      ),
  );
  const textGenerationModelSelection = resolveAppModelSelectionState(settings, serverProviders);
  const textGenInstanceId = textGenerationModelSelection.instanceId;
  const lastCheckedAt =
    serverProviders.length > 0
      ? serverProviders.reduce(
          (latest, provider) => (provider.checkedAt > latest ? provider.checkedAt : latest),
          serverProviders[0]!.checkedAt,
        )
      : null;

  const refreshProviders = useCallback(() => {
    if (refreshingRef.current) return;
    refreshingRef.current = true;
    setIsRefreshingProviders(true);
    if (!primaryEnvironment) {
      refreshingRef.current = false;
      setIsRefreshingProviders(false);
      return;
    }
    void (async () => {
      const result = await refreshServerProviders({
        environmentId: primaryEnvironment.environmentId,
        input: {},
      });
      refreshingRef.current = false;
      setIsRefreshingProviders(false);
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        console.warn("Failed to refresh providers", {
          operation: "refresh-providers",
          environmentId: primaryEnvironment.environmentId,
          ...safeErrorLogAttributes(squashAtomCommandFailure(result)),
        });
      }
    })();
  }, [primaryEnvironment, refreshServerProviders]);

  const runProviderUpdate = useCallback(
    async (candidate: ProviderUpdateCandidate) => {
      if (!primaryEnvironment) return;
      let started = false;
      setUpdatingProviderDrivers((previous) => {
        if (previous.has(candidate.driver)) {
          return previous;
        }
        started = true;
        const next = new Set(previous);
        next.add(candidate.driver);
        return next;
      });
      if (!started) {
        return;
      }

      const result = await updateProvider({
        environmentId: primaryEnvironment.environmentId,
        input: {
          provider: candidate.driver,
          instanceId: candidate.instanceId,
        },
      });
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: `Could not update ${PROVIDER_DISPLAY_NAMES[candidate.driver] ?? candidate.driver}`,
            description:
              error instanceof Error
                ? error.message
                : "The provider update command could not be started.",
          }),
        );
      }
      setUpdatingProviderDrivers((previous) => {
        if (!previous.has(candidate.driver)) {
          return previous;
        }
        const next = new Set(previous);
        next.delete(candidate.driver);
        return next;
      });
    },
    [primaryEnvironment, updateProvider],
  );

  interface InstanceRow {
    readonly instanceId: ProviderInstanceId;
    readonly instance: ProviderInstanceConfig;
    readonly driver: ProviderDriverKind;
    readonly isDefault: boolean;
    readonly isDirty?: boolean;
  }

  const instancesByDriver = new Map<
    ProviderDriverKind,
    Array<[ProviderInstanceId, ProviderInstanceConfig]>
  >();
  for (const [rawId, instance] of Object.entries(settings.providerInstances ?? {})) {
    const driver = instance.driver;
    const list = instancesByDriver.get(driver) ?? [];
    list.push([rawId as ProviderInstanceId, instance]);
    instancesByDriver.set(driver, list);
  }

  const defaultSlotIdsBySource = new Set<string>(
    visibleProviderSettings.map((providerSettings) =>
      String(defaultInstanceIdForDriver(providerSettings.provider)),
    ),
  );

  const rows: InstanceRow[] = [];
  const visibleDriverKinds = new Set<ProviderDriverKind>(
    visibleProviderSettings.map((providerSettings) => providerSettings.provider),
  );

  for (const providerSettings of visibleProviderSettings) {
    type LegacyProviderSettings = (typeof settings.providers)[keyof typeof settings.providers];
    const legacyProviders = settings.providers as Record<string, LegacyProviderSettings>;
    const defaultLegacyProviders = DEFAULT_UNIFIED_SETTINGS.providers as Record<
      string,
      LegacyProviderSettings
    >;
    const driver = providerSettings.provider;
    const defaultInstanceId = defaultInstanceIdForDriver(driver);
    const explicitInstance = settings.providerInstances?.[defaultInstanceId];
    const legacyConfig = legacyProviders[providerSettings.provider];
    const defaultLegacyConfig = defaultLegacyProviders[providerSettings.provider];
    const effectiveInstance: ProviderInstanceConfig =
      explicitInstance ??
      ({
        driver,
        enabled:
          typeof legacyConfig === "object" &&
          legacyConfig !== null &&
          "enabled" in legacyConfig &&
          typeof legacyConfig.enabled === "boolean"
            ? legacyConfig.enabled
            : true,
        config: legacyConfig ?? {},
      } satisfies ProviderInstanceConfig);
    const isDirty =
      explicitInstance !== undefined ||
      (legacyConfig !== undefined && !Equal.equals(legacyConfig, defaultLegacyConfig));
    rows.push({
      instanceId: defaultInstanceId,
      instance: effectiveInstance,
      driver,
      isDefault: true,
      isDirty,
    });
    for (const [id, instance] of instancesByDriver.get(providerSettings.provider) ?? []) {
      if (id === defaultInstanceId) continue;
      rows.push({ instanceId: id, instance, driver: instance.driver, isDefault: false });
    }
  }
  for (const [driver, list] of instancesByDriver) {
    if (visibleDriverKinds.has(driver)) continue;
    for (const [id, instance] of list) {
      rows.push({
        instanceId: id,
        instance,
        driver: instance.driver,
        isDefault: defaultSlotIdsBySource.has(String(id)),
      });
    }
  }

  const updateProviderInstance = (
    row: InstanceRow,
    next: ProviderInstanceConfig,
    options?: {
      readonly textGenerationModelSelection?: Parameters<
        typeof buildProviderInstanceUpdatePatch
      >[0]["textGenerationModelSelection"];
    },
  ) => {
    updateSettings(
      buildProviderInstanceUpdatePatch({
        settings,
        instanceId: row.instanceId,
        instance: next,
        driver: row.driver,
        isDefault: row.isDefault,
        textGenerationModelSelection: options?.textGenerationModelSelection,
      }),
    );
  };

  const deleteProviderInstance = (id: ProviderInstanceId) => {
    updateSettings({
      providerInstances: withoutProviderInstanceKey(settings.providerInstances, id),
      providerModelPreferences: withoutProviderInstanceKey(settings.providerModelPreferences, id),
      favorites: withoutProviderInstanceFavorites(settings.favorites ?? [], id),
    });
  };

  const updateProviderModelPreferences = (
    instanceId: ProviderInstanceId,
    next: {
      readonly hiddenModels: ReadonlyArray<string>;
      readonly modelOrder: ReadonlyArray<string>;
    },
  ) => {
    const hiddenModels = [...new Set(next.hiddenModels.filter((slug) => slug.trim().length > 0))];
    const modelOrder = [...new Set(next.modelOrder.filter((slug) => slug.trim().length > 0))];
    const rest = withoutProviderInstanceKey(settings.providerModelPreferences, instanceId);
    updateSettings({
      providerModelPreferences:
        hiddenModels.length === 0 && modelOrder.length === 0
          ? rest
          : {
              ...rest,
              [instanceId]: {
                hiddenModels,
                modelOrder,
              },
            },
    });
  };

  const updateProviderFavoriteModels = (
    instanceId: ProviderInstanceId,
    nextFavoriteModels: ReadonlyArray<string>,
  ) => {
    const favoriteModels = [
      ...new Set(
        Arr.filterMap(nextFavoriteModels, (slug) => {
          const trimmedSlug = slug.trim();
          return trimmedSlug.length > 0 ? Result.succeed(trimmedSlug) : Result.failVoid;
        }),
      ),
    ];
    updateSettings({
      favorites: [
        ...withoutProviderInstanceFavorites(settings.favorites ?? [], instanceId),
        ...favoriteModels.map((model) => ({ provider: instanceId, model })),
      ],
    });
  };

  const resetDefaultInstance = (driverKind: ProviderDriverKind) => {
    type LegacyProviderSettings = (typeof settings.providers)[keyof typeof settings.providers];
    const defaultLegacyProviders = DEFAULT_UNIFIED_SETTINGS.providers as Record<
      string,
      LegacyProviderSettings | undefined
    >;
    const defaultInstanceId = defaultInstanceIdForDriver(driverKind);
    const defaultLegacyProvider = defaultLegacyProviders[driverKind];
    if (defaultLegacyProvider === undefined) return;
    updateSettings({
      providers: {
        ...settings.providers,
        [driverKind]: defaultLegacyProvider,
      } as typeof settings.providers,
      providerInstances: withoutProviderInstanceKey(settings.providerInstances, defaultInstanceId),
      providerModelPreferences: withoutProviderInstanceKey(
        settings.providerModelPreferences,
        defaultInstanceId,
      ),
      favorites: withoutProviderInstanceFavorites(settings.favorites ?? [], defaultInstanceId),
    });
  };

  return (
    <SettingsPageContainer
      title="Providers"
      description="Connect the tools and runtimes behind your agents."
    >
      <SettingsSection
        title="Providers"
        headerAction={
          <div className="flex items-center gap-1.5">
            <ProviderLastChecked lastCheckedAt={lastCheckedAt} />
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    size="icon-xs"
                    variant="ghost"
                    className="size-5 rounded-sm p-0 text-muted-foreground hover:text-foreground"
                    onClick={() => setIsAddInstanceDialogOpen(true)}
                    aria-label="Add provider instance"
                  >
                    <PlusIcon className="size-3" />
                  </Button>
                }
              />
              <TooltipPopup side="top">Add provider instance</TooltipPopup>
            </Tooltip>
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    size="icon-xs"
                    variant="ghost"
                    className="size-5 rounded-sm p-0 text-muted-foreground hover:text-foreground"
                    disabled={isRefreshingProviders}
                    onClick={() => void refreshProviders()}
                    aria-label="Refresh provider status"
                  >
                    {isRefreshingProviders ? (
                      <LoaderIcon className="size-3 animate-spin" />
                    ) : (
                      <RefreshCwIcon className="size-3" />
                    )}
                  </Button>
                }
              />
              <TooltipPopup side="top">Refresh provider status</TooltipPopup>
            </Tooltip>
          </div>
        }
      >
        {rows.map((row) => {
          const driverOption = getDriverOption(row.driver);
          const liveProvider = serverProviders.find(
            (candidate) => candidate.instanceId === row.instanceId,
          );
          const updateCandidate = liveProvider
            ? providerUpdateCandidateByInstanceId.get(liveProvider.instanceId)
            : undefined;
          const isDriverUpdateRunning =
            updateCandidate !== undefined &&
            (updatingProviderDrivers.has(updateCandidate.driver) ||
              serverProviders.some(
                (provider) =>
                  provider.driver === updateCandidate.driver && isProviderUpdateActive(provider),
              ));
          const showInlineUpdateButton =
            updateCandidate !== undefined &&
            hasOneClickUpdateProviderCandidate(updateCandidate, serverProviders);
          const canRunInlineUpdate =
            updateCandidate !== undefined &&
            canOneClickUpdateProviderCandidate(updateCandidate, serverProviders) &&
            !updatingProviderDrivers.has(updateCandidate.driver);
          const modelPreferences = settings.providerModelPreferences?.[row.instanceId] ?? {
            hiddenModels: [],
            modelOrder: [],
          };
          const favoriteModels = Arr.filterMap(settings.favorites ?? [], (favorite) =>
            favorite.provider === row.instanceId ? Result.succeed(favorite.model) : Result.failVoid,
          );
          const resetLabel = driverOption?.label ?? String(row.driver);
          const headerAction =
            row.isDefault && row.isDirty ? (
              <SettingResetButton
                label={`${resetLabel} provider settings`}
                onClick={() => resetDefaultInstance(row.driver)}
              />
            ) : null;
          return (
            <ProviderInstanceCard
              key={row.instanceId}
              instanceId={row.instanceId}
              instance={row.instance}
              driverOption={driverOption}
              liveProvider={liveProvider}
              isExpanded={openInstanceDetails[row.instanceId] ?? false}
              onExpandedChange={(open) =>
                setOpenInstanceDetails((existing) => ({
                  ...existing,
                  [row.instanceId]: open,
                }))
              }
              onUpdate={(next) => {
                const wasEnabled = row.instance.enabled ?? true;
                const isDisabling = next.enabled === false && wasEnabled;
                const shouldClearTextGen = isDisabling && textGenInstanceId === row.instanceId;
                if (shouldClearTextGen) {
                  updateProviderInstance(row, next, {
                    textGenerationModelSelection:
                      DEFAULT_UNIFIED_SETTINGS.textGenerationModelSelection,
                  });
                } else {
                  updateProviderInstance(row, next);
                }
              }}
              onDelete={row.isDefault ? undefined : () => deleteProviderInstance(row.instanceId)}
              headerAction={headerAction}
              hiddenModels={modelPreferences.hiddenModels}
              favoriteModels={favoriteModels}
              modelOrder={modelPreferences.modelOrder}
              onHiddenModelsChange={(hiddenModels) =>
                updateProviderModelPreferences(row.instanceId, {
                  ...modelPreferences,
                  hiddenModels,
                })
              }
              onFavoriteModelsChange={(favoriteModels) =>
                updateProviderFavoriteModels(row.instanceId, favoriteModels)
              }
              onModelOrderChange={(modelOrder) =>
                updateProviderModelPreferences(row.instanceId, {
                  ...modelPreferences,
                  modelOrder,
                })
              }
              onRunUpdate={
                showInlineUpdateButton && updateCandidate
                  ? () => {
                      if (!canRunInlineUpdate) {
                        return;
                      }
                      void runProviderUpdate(updateCandidate);
                    }
                  : undefined
              }
              isUpdating={showInlineUpdateButton ? isDriverUpdateRunning : undefined}
            />
          );
        })}
      </SettingsSection>

      {isAddInstanceDialogOpen ? (
        <AddProviderInstanceDialog open onOpenChange={setIsAddInstanceDialogOpen} />
      ) : null}
    </SettingsPageContainer>
  );
}

export function ArchivedThreadsPanel() {
  const projects = useProjects();
  const { unarchiveThread, confirmAndDeleteThread } = useThreadActions();
  const environmentIds = useMemo(
    () => [...new Set(projects.map((project) => project.environmentId))],
    [projects],
  );
  const {
    snapshots: archivedSnapshots,
    error: archiveError,
    isLoading: isLoadingArchive,
    refresh: refreshArchivedThreads,
  } = useArchivedThreadSnapshots(environmentIds);

  const archivedGroups = useMemo(() => {
    const projectsByEnvironmentAndId = new Map(
      archivedSnapshots.flatMap(({ environmentId, snapshot }) =>
        snapshot.projects.map(
          (project) =>
            [
              `${environmentId}:${project.id}`,
              {
                id: project.id,
                environmentId,
                name: project.title,
                cwd: project.workspaceRoot,
              },
            ] as const,
        ),
      ),
    );
    const threads = archivedSnapshots.flatMap(({ environmentId, snapshot }) =>
      snapshot.threads.map((thread) => ({
        ...thread,
        environmentId,
      })),
    );

    const archivedProjects = Array.from(projectsByEnvironmentAndId.values());
    const groups: Array<{
      readonly project: (typeof archivedProjects)[number];
      readonly threads: Array<(typeof threads)[number]>;
    }> = [];
    for (const project of archivedProjects) {
      const projectThreads: Array<(typeof threads)[number]> = [];
      for (const thread of threads) {
        if (thread.projectId === project.id && thread.environmentId === project.environmentId) {
          projectThreads.push(thread);
        }
      }
      if (projectThreads.length > 0) {
        groups.push({
          project,
          threads: projectThreads.toSorted((left, right) => {
            const leftKey = left.archivedAt ?? left.createdAt;
            const rightKey = right.archivedAt ?? right.createdAt;
            return rightKey.localeCompare(leftKey) || right.id.localeCompare(left.id);
          }),
        });
      }
    }
    return groups;
  }, [archivedSnapshots]);

  const handleArchivedThreadContextMenu = useCallback(
    async (threadRef: ScopedThreadRef, position: { x: number; y: number }) => {
      const api = readLocalApi();
      if (!api) return;
      const clicked = await api.contextMenu.show(
        [
          { id: "unarchive", label: "Unarchive" },
          { id: "delete", label: "Delete", destructive: true },
        ],
        position,
      );

      if (clicked === "unarchive") {
        const result = await unarchiveThread(threadRef);
        if (result._tag === "Success") {
          refreshArchivedThreads();
        } else if (!isAtomCommandInterrupted(result)) {
          const error = squashAtomCommandFailure(result);
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title: "Failed to unarchive thread",
              description: error instanceof Error ? error.message : "An error occurred.",
            }),
          );
        }
        return;
      }

      if (clicked === "delete") {
        const result = await confirmAndDeleteThread(threadRef);
        if (result._tag === "Success") {
          refreshArchivedThreads();
        } else if (!isAtomCommandInterrupted(result)) {
          const error = squashAtomCommandFailure(result);
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title: "Failed to delete thread",
              description: error instanceof Error ? error.message : "An error occurred.",
            }),
          );
        }
      }
    },
    [confirmAndDeleteThread, refreshArchivedThreads, unarchiveThread],
  );

  return (
    <SettingsPageContainer
      title="Archive"
      description="Revisit previous work and restore it to your workspace."
    >
      {archivedGroups.length === 0 ? (
        <SettingsSection title="Archived threads">
          <SettingsRow
            title={
              <span className="inline-flex items-center gap-2">
                {isLoadingArchive ? (
                  <LoaderIcon className="size-3.5 animate-spin text-muted-foreground" />
                ) : (
                  <ArchiveIcon className="size-3.5 text-muted-foreground" />
                )}
                {isLoadingArchive
                  ? "Loading archived threads"
                  : archiveError
                    ? "Could not load archived threads"
                    : "No archived threads"}
              </span>
            }
            description={
              isLoadingArchive
                ? "Checking connected environments."
                : (archiveError ?? "Archived threads will appear here.")
            }
          />
        </SettingsSection>
      ) : (
        archivedGroups.map(({ project, threads: projectThreads }) => (
          <SettingsSection
            key={project.id}
            title={project.name}
            icon={<ProjectFavicon environmentId={project.environmentId} cwd={project.cwd} />}
          >
            {projectThreads.map((thread) => (
              <SettingsRow
                key={thread.id}
                onContextMenu={(event) => {
                  event.preventDefault();
                  void (async () => {
                    const result = await settlePromise(() =>
                      handleArchivedThreadContextMenu(
                        scopeThreadRef(thread.environmentId, thread.id),
                        {
                          x: event.clientX,
                          y: event.clientY,
                        },
                      ),
                    );
                    if (result._tag === "Failure") {
                      const error = squashAtomCommandFailure(result);
                      toastManager.add(
                        stackedThreadToast({
                          type: "error",
                          title: "Archived thread action failed",
                          description:
                            error instanceof Error ? error.message : "An error occurred.",
                        }),
                      );
                    }
                  })();
                }}
                title={thread.title}
                description={
                  <>
                    Archived {formatRelativeTimeLabel(thread.archivedAt ?? thread.createdAt)}
                    {" \u00b7 Created "}
                    {formatRelativeTimeLabel(thread.createdAt)}
                  </>
                }
                control={
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="h-7 shrink-0 cursor-pointer gap-1.5 px-2.5"
                    onClick={() => {
                      void (async () => {
                        const result = await unarchiveThread(
                          scopeThreadRef(thread.environmentId, thread.id),
                        );
                        if (result._tag === "Success") {
                          refreshArchivedThreads();
                          return;
                        }
                        if (!isAtomCommandInterrupted(result)) {
                          const error = squashAtomCommandFailure(result);
                          toastManager.add(
                            stackedThreadToast({
                              type: "error",
                              title: "Failed to unarchive thread",
                              description:
                                error instanceof Error ? error.message : "An error occurred.",
                            }),
                          );
                        }
                      })();
                    }}
                  >
                    <ArchiveX className="size-3.5" />
                    <span>Unarchive</span>
                  </Button>
                }
              />
            ))}
          </SettingsSection>
        ))
      )}
    </SettingsPageContainer>
  );
}
