import { createFileRoute, redirect } from "@tanstack/react-router";

export const Route = createFileRoute("/settings/account/credits")({
  beforeLoad: () => {
    throw redirect({ to: "/settings/billing", replace: true });
  },
});
