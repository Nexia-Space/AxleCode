import {
  ClockIcon,
  CloudIcon,
  LoaderCircleIcon,
  RefreshCwIcon,
  SparklesIcon,
  TriangleAlertIcon,
} from "lucide-react";
import { useCallback, useState } from "react";

import { useAccountState } from "../../account/AccountAuthProvider";
import { useAccountSnapshot } from "../../account/useAccountSnapshot";
import {
  describeCheckoutFailure,
  openUpgradeDialog,
  startPlanCheckout,
  startRunHoursCheckout,
} from "../billing/UpgradeDialog";
import { PlanCard } from "../billing/PlanPackages";
import { resolveCloudPublicConfig } from "../../cloud/publicConfig";
import { PLAN_ORDER, billingPlanTierFromId, type PlanTier } from "../../entitlements/planCatalog";
import {
  cloudCopyLocked,
  cloudStorageLimitGb,
  extraRunHoursEnabled,
  runMachineLocked,
} from "../../entitlements/gates";
import {
  describeRunHoursStatus,
  formatRunHours,
  formatUsdPrice,
  runHoursTopupPriceUsd,
  runHoursWarningLevel,
} from "../../entitlements/runHours";
import { loadEntitlements } from "../../entitlements/entitlementsStore";
import {
  resolvedBilling,
  resolvedEntitlements,
  useEntitlements,
} from "../../entitlements/useEntitlements";
import { cn } from "../../lib/utils";
import { SettingsSection } from "../settings/settingsLayout";
import { Button } from "../ui/button";
import { Input } from "../ui/input";

/**
 * The plan tab of the billing page: the same plan package cards as the
 * upgrade dialog, rendered inline. Enforcement stays server-side; this section
 * only presents and starts hosted checkouts. An unresolved plan displays as
 * Free — every account falls back to the Free tier — while the note under the
 * heading explains what could not be refreshed.
 */
export function BillingPlanSection() {
  const account = useAccountState();
  const { state: accountSnapshot } = useAccountSnapshot();
  const entitlementSnapshot = useEntitlements();
  const entitlements = resolvedEntitlements(entitlementSnapshot);
  const resolvedPlan = billingPlanTierFromId(entitlements?.planId ?? null);
  const currentPlan: PlanTier = resolvedPlan ?? "free";
  const accountApiUrl = resolveCloudPublicConfig().accountApiUrl;
  const email =
    accountSnapshot.snapshot?.user?.email ??
    account.user?.primaryEmailAddress?.emailAddress ??
    null;
  const [checkoutBusy, setCheckoutBusy] = useState<PlanTier | null>(null);
  const [checkoutError, setCheckoutError] = useState<string | null>(null);

  const checkout = useCallback(
    async (tier: PlanTier) => {
      if (tier === "free" || accountApiUrl === null) return;
      if (account.status !== "signed-in") return;
      setCheckoutBusy(tier);
      setCheckoutError(null);
      try {
        await startPlanCheckout({ accountApiUrl, plan: tier, email });
      } catch (error) {
        setCheckoutError(describeCheckoutFailure(error));
      } finally {
        setCheckoutBusy(null);
      }
    },
    [account.status, accountApiUrl, email],
  );

  const planNote = (() => {
    if (resolvedPlan !== null) return null;
    if (entitlementSnapshot.status === "loading") return "Checking your plan…";
    if (account.status !== "signed-in") return "Sign in to sync your plan across your devices.";
    if (accountApiUrl === null) {
      return "This build has no account service, so plans and checkout are unavailable.";
    }
    return "Your plan could not be refreshed; showing the Free plan until it loads.";
  })();

  const checkoutAvailable = accountApiUrl !== null;

  return (
    <>
      <SettingsSection title="Plans" icon={<SparklesIcon />}>
        <div className="pt-4">
          {planNote !== null ? (
            <p className="pb-3 text-xs leading-5 text-muted-foreground">{planNote}</p>
          ) : null}
          <div className="grid gap-3 sm:grid-cols-2">
            {PLAN_ORDER.map((tier) => (
              <PlanCard
                key={tier}
                tier={tier}
                currentPlan={currentPlan}
                actionDisabled={account.status !== "signed-in" || !checkoutAvailable}
                busy={checkoutBusy === tier}
                onAction={() => void checkout(tier)}
              />
            ))}
          </div>
          {checkoutError !== null ? (
            <p className="pt-3 text-[11px] leading-4 text-destructive-foreground">
              {checkoutError}
            </p>
          ) : null}
          {!checkoutAvailable ? (
            <p className="pt-3 text-[11px] leading-4 text-muted-foreground">
              Paid checkout is not configured in this build.
            </p>
          ) : null}
        </div>
      </SettingsSection>
      <AxleCloudPlanSection />
    </>
  );
}

function formatResetDate(iso: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime())
    ? "Monthly"
    : date.toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

/** Axle Cloud storage, cloud copy, and monthly run-hour allowance. */
function AxleCloudPlanSection() {
  const account = useAccountState();
  const { state: accountSnapshot } = useAccountSnapshot();
  const entitlementSnapshot = useEntitlements();
  const entitlements = resolvedEntitlements(entitlementSnapshot);
  const billing = resolvedBilling(entitlementSnapshot);
  const runHours = billing?.runHours ?? null;
  const accountApiUrl = resolveCloudPublicConfig().accountApiUrl;
  const email =
    accountSnapshot.snapshot?.user?.email ??
    account.user?.primaryEmailAddress?.emailAddress ??
    null;
  const signedIn = account.status === "signed-in";
  const planTier = billingPlanTierFromId(entitlements?.planId ?? null);
  const planName =
    planTier === "pro"
      ? "Pro"
      : planTier === "free"
        ? "Free"
        : entitlementSnapshot.status === "loading"
          ? "Checking…"
          : "Not loaded";
  const storageLimit = cloudStorageLimitGb(entitlements);
  const copyLocked = cloudCopyLocked(entitlements);
  const runLocked = runMachineLocked(entitlements);
  const warningLevel = runHours === null ? "normal" : runHoursWarningLevel(runHours);
  const pricePerHour = runHours?.topupPricePerHourUsd ?? 0;
  const topupAvailable = !runLocked && extraRunHoursEnabled(entitlements) && pricePerHour > 0;
  const [topupHoursText, setTopupHoursText] = useState("10");
  const [topupBusy, setTopupBusy] = useState(false);
  const [topupError, setTopupError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);

  const parsedHours = /^\d+$/u.test(topupHoursText.trim()) ? Number(topupHoursText.trim()) : null;
  const validHours = parsedHours !== null && parsedHours >= 1 && parsedHours <= 500;

  const refresh = useCallback(async () => {
    setRefreshing(true);
    await loadEntitlements(true);
    setRefreshing(false);
  }, []);

  const buyHours = useCallback(async () => {
    if (accountApiUrl === null) {
      setTopupError("Checkout is not configured in this build.");
      return;
    }
    if (!signedIn) {
      setTopupError("Sign in to buy extra run hours.");
      return;
    }
    if (parsedHours === null || parsedHours < 1 || parsedHours > 500) {
      setTopupError("Enter a whole number of hours between 1 and 500.");
      return;
    }
    setTopupBusy(true);
    setTopupError(null);
    try {
      await startRunHoursCheckout({ accountApiUrl, hours: parsedHours, email });
    } catch (error) {
      setTopupError(describeCheckoutFailure(error));
    } finally {
      setTopupBusy(false);
    }
  }, [accountApiUrl, email, parsedHours, signedIn]);

  return (
    <SettingsSection
      title="Axle Cloud"
      icon={<CloudIcon />}
      headerAction={
        <Button
          size="xs"
          variant="outline"
          disabled={!signedIn || refreshing}
          onClick={() => void refresh()}
        >
          <RefreshCwIcon className={refreshing ? "animate-spin" : undefined} />
          Refresh
        </Button>
      }
    >
      <div className="space-y-4 py-5">
        <p className="max-w-prose text-[13px] leading-5 text-muted-foreground">
          PWA access works from any network while this laptop is on. Pro also keeps a cloud copy of
          your sessions and files so you can connect while this laptop is off.
        </p>

        <div className="grid gap-3 sm:grid-cols-3">
          <div className="rounded-xl border border-border bg-card/40 p-4">
            <p className="text-[11px] text-muted-foreground">Plan</p>
            <p className="mt-1 text-sm font-semibold text-foreground">{planName}</p>
            <p className="mt-1 text-[11px] leading-4 text-muted-foreground">
              {planTier === "pro"
                ? "PWA with this laptop off, plus cloud copy of sessions and files."
                : planTier === "free"
                  ? "PWA from your phone while this laptop is on."
                  : "Sign in or refresh to load your plan."}
            </p>
          </div>
          <div className="rounded-xl border border-border bg-card/40 p-4">
            <p className="text-[11px] text-muted-foreground">Cloud copy</p>
            <p className="mt-1 text-sm font-semibold text-foreground">
              {entitlements === null ? "Checking…" : copyLocked ? "Pro only" : "On"}
            </p>
            <p className="mt-1 text-[11px] leading-4 text-muted-foreground">
              {copyLocked
                ? "Included with Pro. Free keeps sessions on your laptop."
                : "Sessions and files are kept in the cloud."}
            </p>
          </div>
          <div className="rounded-xl border border-border bg-card/40 p-4">
            <p className="text-[11px] text-muted-foreground">Cloud storage</p>
            <p className="mt-1 text-sm font-semibold text-foreground">
              {storageLimit === null
                ? "Checking…"
                : storageLimit > 0
                  ? `${storageLimit} GB`
                  : "None"}
            </p>
            <p className="mt-1 text-[11px] leading-4 text-muted-foreground">
              {storageLimit !== null && storageLimit > 0
                ? "For cloud copies and project files."
                : "Cloud storage is included with Pro (10 GB)."}
            </p>
          </div>
        </div>

        {runLocked ? (
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border bg-card/40 p-4">
            <div className="flex items-start gap-2">
              <ClockIcon className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
              <div>
                <p className="text-sm font-medium text-foreground">Cloud run machine</p>
                <p className="mt-0.5 max-w-prose text-xs leading-5 text-muted-foreground">
                  Pro includes 60 run hours every month for installs, dev servers, and builds, plus
                  paid extra hours when you need more.
                </p>
              </div>
            </div>
            <Button size="xs" variant="outline" onClick={() => openUpgradeDialog("run-machine")}>
              Upgrade to Pro
            </Button>
          </div>
        ) : runHours !== null ? (
          <div
            className={cn(
              "rounded-xl border p-4",
              warningLevel === "exhausted"
                ? "border-destructive/40 bg-destructive/5"
                : warningLevel === "warning"
                  ? "border-warning/40 bg-warning/5"
                  : "border-border bg-card/40",
            )}
          >
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div>
                <p className="text-sm font-medium text-foreground">Cloud run machine</p>
                <p className="mt-0.5 text-xs leading-5 text-muted-foreground">
                  {describeRunHoursStatus(runHours)}
                  {runHours.activeSession !== null ? " Run machine is active." : ""}
                </p>
              </div>
              <div className="text-right">
                <p className="text-2xl font-semibold tracking-tight tabular-nums text-foreground">
                  {formatRunHours(runHours.remainingHours)} h
                </p>
                <p className="text-[11px] text-muted-foreground">left this month</p>
              </div>
            </div>
            {warningLevel !== "normal" ? (
              <div
                className={cn(
                  "mt-3 flex items-start gap-2 rounded-lg border px-3 py-2 text-xs leading-5",
                  warningLevel === "exhausted"
                    ? "border-destructive/40 bg-destructive/8 text-destructive-foreground"
                    : "border-warning/40 bg-warning/8 text-warning-foreground",
                )}
              >
                <TriangleAlertIcon className="mt-0.5 size-3.5 shrink-0" />
                <span>
                  {warningLevel === "exhausted"
                    ? "Run hours are exhausted. Buy extra hours or wait for the monthly reset."
                    : "You have used at least 80% of your run hours. Consider topping up before your next run."}
                </span>
              </div>
            ) : null}
            <div className="mt-4 grid grid-cols-2 gap-3 text-[11px] text-muted-foreground sm:grid-cols-4">
              <div>
                <span className="block text-xs font-medium tabular-nums text-foreground">
                  {formatRunHours(runHours.includedHours)} h
                </span>
                Included monthly
              </div>
              <div>
                <span className="block text-xs font-medium tabular-nums text-foreground">
                  {formatRunHours(runHours.usedHours)} h
                </span>
                Used this month
              </div>
              <div>
                <span className="block text-xs font-medium tabular-nums text-foreground">
                  {formatRunHours(runHours.extraHours)} h
                </span>
                Extra hours balance
              </div>
              <div>
                <span className="block text-xs font-medium text-foreground">
                  {formatResetDate(runHours.resetsAt)}
                </span>
                Monthly reset
              </div>
            </div>
          </div>
        ) : (
          <div className="rounded-xl border border-border bg-card/40 p-4">
            <p className="text-sm font-medium text-foreground">Cloud run machine</p>
            <p className="mt-0.5 text-xs leading-5 text-muted-foreground">
              {entitlementSnapshot.status === "loading"
                ? "Checking your run hours…"
                : "Run hours are unavailable for this account right now."}
            </p>
          </div>
        )}

        <div className="rounded-xl border border-border bg-card/40 p-4">
          <div className="flex items-start gap-2">
            <ClockIcon className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
            <div>
              <p className="text-sm font-medium text-foreground">Extra run hours</p>
              <p className="mt-0.5 max-w-prose text-xs leading-5 text-muted-foreground">
                {topupAvailable
                  ? `${formatUsdPrice(pricePerHour)} per hour. Extra hours carry over every month and never expire.`
                  : "Extra run hours are available on Pro."}
              </p>
            </div>
          </div>
          {topupAvailable ? (
            <div className="mt-3 flex flex-col gap-2 sm:flex-row sm:items-end">
              <label className="sm:w-40">
                <span className="mb-1 block text-[11px] text-muted-foreground">Hours to add</span>
                <Input
                  type="number"
                  min={1}
                  max={500}
                  step={1}
                  value={topupHoursText}
                  aria-label="Extra run hours to buy"
                  className="h-9 text-[13px]"
                  onChange={(event) => setTopupHoursText(event.target.value)}
                />
              </label>
              <Button
                size="sm"
                className="h-9 sm:min-w-44"
                disabled={topupBusy || !validHours}
                onClick={() => void buyHours()}
              >
                {topupBusy ? (
                  <LoaderCircleIcon className="size-3.5 animate-spin" />
                ) : (
                  <ClockIcon className="size-3.5" />
                )}
                {validHours && parsedHours !== null
                  ? `Buy ${parsedHours} h for ${formatUsdPrice(
                      runHoursTopupPriceUsd(parsedHours, pricePerHour),
                    )}`
                  : "Buy extra hours"}
              </Button>
            </div>
          ) : (
            <p className="mt-2 text-[11px] leading-4 text-muted-foreground">
              {!signedIn
                ? "Sign in to buy extra run hours."
                : accountApiUrl === null
                  ? "Checkout is not configured in this build."
                  : "Upgrade to Pro to buy extra run hours."}
            </p>
          )}
          {topupError !== null ? (
            <p className="mt-2 text-[11px] leading-4 text-destructive-foreground">{topupError}</p>
          ) : null}
        </div>
      </div>
    </SettingsSection>
  );
}
