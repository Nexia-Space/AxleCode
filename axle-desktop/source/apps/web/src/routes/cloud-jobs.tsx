import { createFileRoute } from "@tanstack/react-router";

import { CloudJobsPage } from "../components/cloud/CloudJobsPage";

export const Route = createFileRoute("/cloud-jobs")({
  component: CloudJobsPage,
});
