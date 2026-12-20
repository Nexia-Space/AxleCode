"use client";

import { ArrowUpRight, Check } from "lucide-react";
import { cn } from "@/lib/cn";
import { Button } from "@/components/ui/button";
import { RevealGroup, RevealItem } from "@/components/fx/reveal";

const PLANS = [
  {
    name: "Free",
    price: "$0",
    unit: "forever",
    tagline: "The complete focused workspace for local projects and everyday work.",
    badge: "Start here",
    cta: "Download free",
    highlight: false,
    note: "No payment details required.",
    features: [
      "Local projects and persistent conversations",
      "100 Axle credits every day",
      "Up to 2 scheduled tasks",
      "Phone access while your desktop is on",
    ],
  },
  {
    name: "Pro",
    price: "$20",
    unit: "for 30 days",
    tagline: "Cloud continuity and more capacity when the work needs to keep moving.",
    badge: "One-time pass",
    cta: "Choose Pro in app",
    highlight: true,
    note: "A one-time pass, activated in the app.",
    features: [
      "Everything in Free",
      "2,000 Axle credits each month",
      "60 included cloud run hours",
      "10 GB cloud storage",
      "Up to 50 scheduled tasks",
      "4 concurrent cloud workspaces",
    ],
  },
] as const;

export function PricingCards() {
  return (
    <RevealGroup className="mx-auto grid max-w-5xl gap-4 md:grid-cols-2">
      {PLANS.map((plan) => (
        <RevealItem key={plan.name} className="h-full">
          <div
            className={cn(
              "hairline flex h-full flex-col rounded-[24px] p-6 sm:p-7",
              plan.highlight
                ? "bg-[#161616] ring-1 ring-white/15"
                : "bg-[#101010]",
            )}
          >
            <div className="flex items-center justify-between gap-3">
              <h3 className="text-xl tracking-tight">{plan.name}</h3>
              {plan.badge ? (
                <span
                  className={cn(
                    "shrink-0 rounded-full border px-2.5 py-1 font-mono text-[10px]",
                    plan.highlight
                      ? "border-white/25 text-paper"
                      : "border-white/15 text-paper",
                  )}
                >
                  {plan.badge}
                </span>
              ) : null}
            </div>
            <p className="mt-3 min-h-10 text-sm text-mute">{plan.tagline}</p>
            <div className="mt-8 flex min-h-[61px] items-baseline gap-2">
              <span className="text-[54px] leading-none tracking-[-0.06em]">
                {plan.price}
              </span>
              <span className="text-sm text-mute">/ {plan.unit}</span>
            </div>
            <p className="mt-4 min-h-8 text-xs text-mute">{plan.note}</p>
            <Button
              href="/download"
              variant={plan.highlight ? "primary" : "secondary"}
              className="mt-7 w-full"
            >
              {plan.cta} <ArrowUpRight size={16} />
            </Button>
            <ul className="mt-8 space-y-4 border-t border-white/10 pt-7">
              {plan.features.map((feature) => (
                <li
                  key={feature}
                  className="flex items-start gap-3 text-[13px] leading-6 text-mute"
                >
                  <Check
                    size={15}
                    className="mt-1 shrink-0 text-paper"
                    aria-hidden="true"
                  />
                  {feature}
                </li>
              ))}
            </ul>
          </div>
        </RevealItem>
      ))}
    </RevealGroup>
  );
}
