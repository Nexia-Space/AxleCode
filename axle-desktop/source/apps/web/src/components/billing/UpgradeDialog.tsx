import { SparklesIcon } from "lucide-react";
import { useCallback, useState, useSyncExternalStore } from "react";
import { CloudJobsClient } from "@axle/client-runtime/cloud/jobs";

import { useAccountState } from "../../account/AccountAuthProvider";
import { readClerkAccountToken } from "../../account/clerkRuntime";
import { useAccountSnapshot } from "../../account/useAccountSnapshot";
import { resolveCloudPublicConfig } from "../../cloud/publicConfig";
import {
  PLAN_ORDER,
  billingPlanTierFromId,
  resolvePricingUrl,
  type PlanTier,
} from "../../entitlements/planCatalog";
import { useEntitlements, resolvedEntitlements } from "../../entitlements/useEntitlements";
import { PlanCard } from "./PlanPackages";
import {
  Dialog,
  DialogDescription,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";

export type UpgradeReason =
  | "models"
  | "cloud-jobs"
  | "run-machine"
  | "schedules"
  | "pull-request-reviews"
  | "plugins"
  | "account-menu";

const REASON_COPY: Record<UpgradeReason, { readonly title: string; readonly description: string }> =
  {
    models: {
      title: "This model is included with Pro",
      description:
        "Pro unlocks 2,000 monthly credits, cloud copy of sessions and files, a run machine, and higher scheduled-task limits.",
    },
    "cloud-jobs": {
      title: "Cloud schedules are part of Pro",
      description:
        "Cloud schedules run on Axle runners even when this computer is off, with an included monthly credit bundle.",
    },
    "run-machine": {
      title: "Cloud run machines are part of Pro",
      description:
        "Pro includes 60 run hours every month for installs, dev servers, and builds in the cloud, plus paid extra hours when you need more.",
    },
    schedules: {
      title: "You have reached the Free scheduled-task limit",
      description:
        "Pro raises the limit so recurring work can keep running across all of your chats.",
    },
    "pull-request-reviews": {
      title: "Model-assisted pull-request reviews are part of Pro",
      description:
        "Pro reviews your pull requests with the model of your choice and posts the findings back to GitHub.",
    },
    plugins: {
      title: "Jira, Notion, Slack, and email plugins are part of Pro",
      description:
        "GitHub is included on Free. Pro unlocks the other plugins, monthly credits, run hours, and cloud schedules.",
    },
    "account-menu": {
      title: "Get more out of Axle",
      description:
        "Pro adds 2,000 monthly credits, cloud copy of sessions and files, 10 GB cloud storage, a cloud run machine with 60 hours every month, and pull-request reviews.",
    },
  };

interface UpgradeDialogState {
  readonly open: boolean;
  readonly reason: UpgradeReason;
}

let dialogState: UpgradeDialogState = { open: false, reason: "account-menu" };
const listeners = new Set<() => void>();

function publish(next: UpgradeDialogState): void {
  dialogState = next;
  for (const listener of listeners) {
    listener();
  }
}

export function openUpgradeDialog(reason: UpgradeReason = "account-menu"): void {
  publish({ open: true, reason });
}

export function closeUpgradeDialog(): void {
  publish({ ...dialogState, open: false });
}

function subscribeUpgradeDialog(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function readUpgradeDialogState(): UpgradeDialogState {
  return dialogState;
}

export function openExternalUrl(url: string): void {
  const openExternal = window.desktopBridge?.openExternal;
  if (typeof openExternal === "function") {
    void openExternal(url);
    return;
  }
  window.open(url, "_blank", "noopener,noreferrer");
}

/**
 * Say why checkout failed.
 *
 * Every call site used to discard the error and show "Could not start
 * checkout. Please try again." - advice that is wrong for most of these
 * causes, and which left no way to tell a misconfigured plan from an expired
 * session. The failures below reach people through entirely different fixes,
 * so they are worth naming.
 */
export function describeCheckoutFailure(error: unknown): string {
  const code =
    error !== null && typeof error === "object" && "code" in error
      ? String((error as { readonly code: unknown }).code)
      : null;
  switch (code) {
    case "unauthorized":
      return "Your sign-in has expired. Sign out and back in, then try again.";
    case "billing_not_configured":
      return "Billing is not available for this plan yet. Please contact support.";
    case "billing_payment_method_unavailable":
      return "Card checkout is not available yet. Please contact support to enable payments.";
    case "billing_provider_error":
      return "The payment provider could not start a checkout. Try again shortly.";
    case "run_hours_not_entitled":
      return "Extra run hours are available on Pro. Upgrade to Pro to buy more.";
    case "invalid_hours":
      return "Enter at least 2 hours, up to 500.";
    case "run_machine_not_entitled":
      return "Cloud run machines are part of Pro.";
    case "run_hours_exhausted":
      return "You have used all of your run hours. Top up or wait for the monthly reset.";
    default:
      break;
  }
  // Nothing recognised: show what there is rather than inventing advice.
  const detail = error instanceof Error ? error.message : String(error);
  return detail.trim().length > 0
    ? `Could not start checkout: ${detail}`
    : "Could not start checkout. Please try again.";
}

/** Shared by the dialog and the billing page so both start checkout the same way. */
export async function startPlanCheckout(options: {
  readonly accountApiUrl: string;
  readonly plan: Exclude<PlanTier, "free">;
  readonly email: string | null;
}): Promise<void> {
  const client = new CloudJobsClient({
    baseUrl: options.accountApiUrl,
    getToken: readClerkAccountToken,
  });
  const session = await client.createCheckoutSession({
    plan: options.plan,
    ...(options.email !== null ? { email: options.email } : {}),
  });
  openExternalUrl(session.checkoutUrl);
}

/** One-time credit pack: the buyer chose the whole-dollar amount in our UI. */
export async function startCreditsCheckout(options: {
  readonly accountApiUrl: string;
  readonly usd: number;
  readonly email: string | null;
}): Promise<void> {
  const client = new CloudJobsClient({
    baseUrl: options.accountApiUrl,
    getToken: readClerkAccountToken,
  });
  const session = await client.createCheckoutSession({
    plan: "credits",
    usd: options.usd,
    ...(options.email !== null ? { email: options.email } : {}),
  });
  openExternalUrl(session.checkoutUrl);
}

/** One-time run-hour top-up, priced server-side (at least $1.00, up to 500 hours). */
export async function startRunHoursCheckout(options: {
  readonly accountApiUrl: string;
  readonly hours: number;
  readonly email: string | null;
}): Promise<void> {
  const client = new CloudJobsClient({
    baseUrl: options.accountApiUrl,
    getToken: readClerkAccountToken,
  });
  const session = await client.createCheckoutSession({
    plan: "run-hours",
    hours: options.hours,
    ...(options.email !== null ? { email: options.email } : {}),
  });
  openExternalUrl(session.checkoutUrl);
}

/** Renders once at the app root; opened through `openUpgradeDialog`. */
export function UpgradeDialogHost() {
  const state = useSyncExternalStore(
    subscribeUpgradeDialog,
    readUpgradeDialogState,
    readUpgradeDialogState,
  );
  const account = useAccountState();
  const { state: accountSnapshot } = useAccountSnapshot();
  const entitlements = resolvedEntitlements(useEntitlements());
  const currentPlan = billingPlanTierFromId(entitlements?.planId ?? null);
  const pricingUrl = resolvePricingUrl();
  const accountApiUrl = resolveCloudPublicConfig().accountApiUrl;
  const email =
    accountSnapshot.snapshot?.user?.email ??
    account.user?.primaryEmailAddress?.emailAddress ??
    null;
  const [checkoutBusy, setCheckoutBusy] = useState<PlanTier | null>(null);
  const [checkoutError, setCheckoutError] = useState<string | null>(null);
  const copy = REASON_COPY[state.reason];

  const startCheckout = useCallback(
    async (tier: PlanTier) => {
      if (tier === "free") {
        closeUpgradeDialog();
        return;
      }
      if (accountApiUrl === null) {
        // Deployments without an account API fall back to the marketing page.
        if (pricingUrl !== null) openExternalUrl(pricingUrl);
        return;
      }
      if (account.status !== "signed-in") {
        setCheckoutError("Sign in to upgrade.");
        return;
      }
      setCheckoutBusy(tier);
      setCheckoutError(null);
      try {
        await startPlanCheckout({ accountApiUrl, plan: tier, email });
        closeUpgradeDialog();
      } catch (error) {
        setCheckoutError(describeCheckoutFailure(error));
      } finally {
        setCheckoutBusy(null);
      }
    },
    [account.status, accountApiUrl, email, pricingUrl],
  );

  const checkoutAvailable = accountApiUrl !== null || pricingUrl !== null;

  return (
    <Dialog
      open={state.open}
      onOpenChange={(open) => {
        if (!open) closeUpgradeDialog();
      }}
    >
      <DialogPopup className="max-w-5xl">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <SparklesIcon className="size-4 text-muted-foreground" />
            {copy.title}
          </DialogTitle>
          <DialogDescription>{copy.description}</DialogDescription>
        </DialogHeader>
        <DialogPanel className="grid gap-3 sm:grid-cols-2" scrollFade={false}>
          {PLAN_ORDER.map((tier) => (
            <PlanCard
              key={tier}
              tier={tier}
              currentPlan={currentPlan}
              actionDisabled={!checkoutAvailable}
              busy={checkoutBusy === tier}
              onAction={() => void startCheckout(tier)}
            />
          ))}
          {checkoutError !== null ? (
            <p className="text-[11px] leading-4 text-destructive-foreground sm:col-span-2">
              {checkoutError}
            </p>
          ) : null}
          {!checkoutAvailable ? (
            <p className="text-[11px] leading-4 text-muted-foreground sm:col-span-2">
              Paid checkout is not configured in this build.
            </p>
          ) : null}
        </DialogPanel>
      </DialogPopup>
    </Dialog>
  );
}
