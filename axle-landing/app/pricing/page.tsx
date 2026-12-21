import type { Metadata } from "next";
import { PageHero } from "@/components/site/page-hero";
import { PricingBody } from "@/components/site/pricing-body";
import { CTASection } from "@/components/site/cta-section";

export const metadata: Metadata = {
  title: "Pricing",
  description:
    "Use Axle free, then choose a one-time $20 Pro pass for 30 days of cloud storage, included run hours, and more capacity.",
};

export default function PricingPage() {
  return (
    <>
      <PageHero
        eyebrow="A little less friction"
        title={
          <>
            Start with an idea.
            <br />
            <span className="text-mute">The workspace is on us.</span>
          </>
        }
        copy="Start with the complete focused workspace for free. Choose the $20 Pro pass for 30 days whenever you need cloud continuity, more credits, and more room for long-running work."
      />
      <PricingBody />
      <CTASection
        title="Your next project starts here."
        copy="Download Axle, open a real project, and add Pro only when you need more cloud capacity."
      />
    </>
  );
}
