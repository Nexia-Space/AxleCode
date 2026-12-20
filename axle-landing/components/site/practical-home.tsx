import type { ComponentType } from "react";
import Link from "next/link";
import {
	ArrowUpRight,
	CheckCircle2,
	Cpu,
	FileText,
	FolderSearch,
	GitPullRequest,
	ListChecks,
	MessageSquare,
	Settings2,
	ShieldCheck,
	TerminalSquare,
} from "lucide-react";

type Icon = ComponentType<{ size?: number; strokeWidth?: number; className?: string }>;

const practicalCards: {
	tag: string;
	title: string;
	copy: string;
	href: string;
	link: string;
	icon: Icon;
	labels: string[];
}[] = [
	{
		tag: "01 / Project context",
		title: "Works from the files you already have.",
		copy: "Axle searches the repository, follows relevant references, and keeps the source behind its answer available to inspect.",
		href: "/features",
		link: "See code-aware tools",
		icon: FolderSearch,
		labels: ["Files", "Git", "References"],
	},
	{
		tag: "02 / Planning",
		title: "Separates thinking from changing.",
		copy: "Use read-only Plan mode to work through an approach before edits or commands happen. Sensitive actions wait for your approval.",
		href: "/features",
		link: "Explore Plan mode",
		icon: ListChecks,
		labels: ["Read only", "Approvals", "No surprise edits"],
	},
	{
		tag: "03 / Local workflow",
		title: "Uses the tools your project already runs.",
		copy: "Work with your package manager, test runner, terminal, and Git commands without moving the project into a separate environment.",
		href: "/features",
		link: "See terminal and Git tools",
		icon: TerminalSquare,
		labels: ["Terminal", "Tests", "Build"],
	},
];

export function PracticalWorkflowCards() {
	return (
		<div className="explain-card-grid">
			{practicalCards.map(({ tag, title, copy, href, link, icon: Icon, labels }) => (
				<article className="explain-card hairline" key={tag}>
					<div className="explain-card-visual" aria-hidden="true">
						<span className="explain-icon">
							<Icon size={31} strokeWidth={1.25} />
						</span>
						<div className="explain-labels">
							{labels.map((label) => (
								<span key={label}>{label}</span>
							))}
						</div>
					</div>
					<div className="explain-card-copy">
						<span className="mono-label">{tag}</span>
						<h3>{title}</h3>
						<p>{copy}</p>
						<Link href={href}>
							{link}
							<ArrowUpRight size={15} />
						</Link>
					</div>
				</article>
			))}
		</div>
	);
}

const controlRows = [
	{
		icon: Cpu,
		title: "Choose the model",
		copy: "Bring your own provider account and select the model that fits the task.",
	},
	{
		icon: ShieldCheck,
		title: "Set the boundary",
		copy: "Decide when Axle asks before editing files or running commands.",
	},
	{
		icon: FileText,
		title: "Keep project context",
		copy: "Use your existing project instructions so the work follows your conventions.",
	},
];

export function WorkspaceControlsVisual() {
	return (
		<div className="controls-representation hairline">
			<div className="controls-representation-head">
				<span>
					<Settings2 size={16} />
					What stays yours
				</span>
				<small>Configured per workspace</small>
			</div>
			<div className="controls-representation-body">
				{controlRows.map(({ icon: Icon, title, copy }, index) => (
					<div className="control-representation-row" key={title}>
						<span className="control-representation-icon">
							<Icon size={18} strokeWidth={1.4} />
						</span>
						<div>
							<span className="mono-label">0{index + 1}</span>
							<h3>{title}</h3>
							<p>{copy}</p>
						</div>
					</div>
				))}
			</div>
		</div>
	);
}

const workflowStages = [
	{
		icon: MessageSquare,
		title: "Request",
		copy: "Describe the outcome you need in plain language.",
	},
	{
		icon: FolderSearch,
		title: "Read",
		copy: "Axle follows the files and project context that matter.",
	},
	{
		icon: ListChecks,
		title: "Plan",
		copy: "Review the approach and the actions that need approval.",
	},
	{
		icon: CheckCircle2,
		title: "Review",
		copy: "Inspect the edit and the checks before you keep the change.",
	},
];

export function WorkflowDemoVisual() {
	return (
		<div className="workflow-representation hairline" aria-label="How a request moves through Axle">
			<div className="workflow-representation-head">
				<span>
					<GitPullRequest size={15} />
					Request to review
				</span>
				<small>You approve the key steps</small>
			</div>
			<div className="workflow-representation-body">
				{workflowStages.map(({ icon: Icon, title, copy }, index) => (
					<div className="workflow-representation-step" key={title}>
						<div className="workflow-step-mark">
							<span>0{index + 1}</span>
							<Icon size={20} strokeWidth={1.3} />
						</div>
						<h3>{title}</h3>
						<p>{copy}</p>
					</div>
				))}
			</div>
		</div>
	);
}
