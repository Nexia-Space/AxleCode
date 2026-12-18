import { createFileRoute } from "@tanstack/react-router";

import { BillingPlanSection } from "../components/account/BillingSection";

/**
 * Billing lives in the Settings sidebar. Enforcement stays server-side; this
 * page presents the plan catalog, Axle Cloud usage, and hosted checkout.
 */
function BillingRoutePage() {
  return (
    <div className="scrollbar-gutter-both min-h-0 min-w-0 flex-1 overflow-y-auto overscroll-contain px-5 py-8 sm:px-10 sm:py-11">
      <div className="mx-auto flex w-full max-w-3xl flex-col gap-9 pb-12">
        <div className="space-y-2 pb-1">
          <h1 className="text-2xl leading-8 font-semibold tracking-tight text-foreground">
            Billing
          </h1>
          <p className="max-w-prose text-sm leading-6 text-muted-foreground">
            Your plan, Axle Cloud storage and run hours, and extra run-hour top-ups. Checkouts open
            in Bachs&apos;s secure hosted page.
          </p>
        </div>

        <BillingPlanSection />
      </div>
    </div>
  );
}

export const Route = createFileRoute("/settings/billing")({
  component: BillingRoutePage,
});
