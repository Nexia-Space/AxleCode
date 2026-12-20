import type { Metadata } from "next";
import Link from "next/link";
import {
	ArrowUpRight,
	ArrowRight,
	Check,
	Code2,
	Braces,
	CalendarClock,
	Cloud,
	FolderOpen,
	GitPullRequest,
	KeyRound,
	Puzzle,
} from "lucide-react";
import { Reveal, RevealGroup, RevealItem } from "@/components/fx/reveal";
import { Magnetic } from "@/components/fx/magnetic";
import { MeshBackdrop } from "@/components/fx/mesh-backdrop";
import { Parallax } from "@/components/fx/parallax";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { HeroHeadline } from "@/components/site/hero-headline";
import { AppScreenshot } from "@/components/site/app-window";
import { DownloadButton } from "@/components/site/download-button";
import { BrandLogo } from "@/components/site/brand-logo";
import { providerLogo } from "@/lib/brand-logos";
import { MODEL_PROVIDERS } from "@/lib/catalog";
import { CTASection } from "@/components/site/cta-section";
import {
	HomeIntegrations,
} from "@/components/site/home-visuals";
import {
	PracticalWorkflowCards,
	WorkflowDemoVisual,
	WorkspaceControlsVisual,
} from "@/components/site/practical-home";
export const metadata: Metadata = {
	title: { absolute: "Axle — What would you like to build?" },
	description:
		"Axle is a desktop workspace for AI-assisted development. Bring a project, choose a model, and work through the change together — from the first question to the final diff.",
};
const surfaces = [
	{
		icon: FolderOpen,
		title: "Projects and chats",
		copy: "Group the work by project and keep every conversation with it. Threads stay on your machine, ready to pick back up.",
	},
	{
		icon: GitPullRequest,
		title: "Pull requests",
		copy: "Read a pull request, follow the diff, and leave your review without opening another app.",
	},
	{
		icon: Cloud,
		title: "Cloud jobs",
		copy: "Hand a long-running task to a cloud worker, close the lid, and come back to the result.",
	},
	{
		icon: Puzzle,
		title: "Plugins",
		copy: "Add capability with plugins and MCP servers, then keep them under the permissions you set.",
	},
	{
		icon: CalendarClock,
		title: "Schedules",
		copy: "Put the repetitive work on a schedule so it happens without you asking twice.",
	},
	{
		icon: KeyRound,
		title: "Your own provider",
		copy: "Bring a base URL and an API key. Axle identifies the provider, lists the models it serves, and lets you switch between them.",
	},
];
const marqueeProviders = MODEL_PROVIDERS.filter(
	(p) => !["nvidia-nim", "agent-router", "custom"].includes(p.id),
);
export default function HomePage() {
	return (
		<>
			<section className="home-hero">
				<div className="hero-mesh">
					<MeshBackdrop />
				</div>
				<div className="site-container relative">
					<HeroHeadline />
					<Reveal delay={0.2}>
						<p className="hero-description">
							Axle is a desktop workspace for AI-assisted
							development. Bring your project, choose a model,
							<br className="desktop-break" /> and work through
							the change together — from the first question to the
							final diff.
						</p>
					</Reveal>
					<Reveal delay={0.3}>
						<div className="hero-actions">
							<div className="hero-cta-glow" aria-hidden="true" />
							<Magnetic>
								<DownloadButton
									className="hero-download"
									mobileLabel="Download for mobile"
								/>
							</Magnetic>
							<Button href="/features" variant="secondary">
								Explore features
								<ArrowUpRight size={23} />
							</Button>
						</div>
					</Reveal>
					<Reveal delay={0.4} y={18} className="hero-product">
						<Parallax distance={18}>
							<AppScreenshot />
						</Parallax>
					</Reveal>
					<div className="hero-footnote">
						<span>
							Designed for your flow. Built for your machine.
						</span>
						<Link href="/download">
							macOS, Windows & Linux
							<ArrowUpRight size={12} />
						</Link>
					</div>
				</div>
			</section>
			<section className="compat-section site-container">
				<Reveal>
					<p className="mono-label text-center">
						Great models. One place to make them yours.
					</p>
					<div className="provider-logos">
						<div className="provider-track">
							{[0, 1].map((set) => (
								<div className="provider-set" key={set}>
									{marqueeProviders.map((p) => (
										<Link key={p.id} href="/models">
											<span className="provider-mark">
												<BrandLogo
													logo={providerLogo(p.id)}
												/>
											</span>
											{p.name}
										</Link>
									))}
								</div>
							))}
						</div>
					</div>
				</Reveal>
			</section>
			<section className="home-section site-container" id="features">
				<Reveal>
					<div className="section-kicker">
						<span />
						Built into every request
					</div>
					<div className="home-section-heading">
						<h2>
							Understand the code.
							<br />
							<span>Plan. Change. Check.</span>
						</h2>
						<p>
							Axle works inside your existing repository.
							<br />
							It can read files, pause before changes,
							<br />
							and run the tools your project already uses.
						</p>
					</div>
				</Reveal>
				<Reveal delay={0.08}>
					<PracticalWorkflowCards />
				</Reveal>
			</section>
			<section className="home-section site-container">
				<Reveal>
					<div className="section-kicker">
						<span />
						One window for the whole loop
					</div>
					<div className="home-section-heading">
						<h2>
							Pull requests. Cloud jobs.
							<br />
							<span>A schedule for the rest.</span>
						</h2>
						<div>
							<p>
								The work rarely stays in one place.
								<br />
								Axle keeps the pieces in the same sidebar.
							</p>
							<Link className="text-link" href="/product">
								See the workspace
								<ArrowUpRight size={16} />
							</Link>
						</div>
					</div>
				</Reveal>
				<RevealGroup className="mt-14 grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
					{surfaces.map(({ icon: Icon, title, copy }) => (
						<RevealItem key={title} className="h-full">
							<Card className="surface-card flex h-full flex-col overflow-hidden !rounded-[20px] !bg-[#101010] p-7">
								<Icon
									className="surface-background-icon"
									strokeWidth={0.9}
									aria-hidden="true"
								/>
								<span
									className="corner-glow"
									aria-hidden="true"
								/>
								<div className="surface-card-content">
									<Icon
										size={20}
										strokeWidth={1.5}
										className="mb-6 text-mute"
										aria-hidden="true"
									/>
									<h3 className="text-lg font-medium tracking-[-.02em]">
										{title}
									</h3>
									<p className="mt-3 text-[13px] leading-7 text-mute">
										{copy}
									</p>
								</div>
							</Card>
						</RevealItem>
					))}
				</RevealGroup>
			</section>
			<section className="home-section site-container">
				<div className="split-section">
					<Reveal>
						<div className="section-kicker">
							<span />
							Your setup, your controls
						</div>
						<h2>
							Your models. Your keys.
							<br />
							<span>Your rules.</span>
						</h2>
						<p className="split-copy">
							Choose the provider for the task, keep credentials in
							your own account, and decide when Axle needs
							permission before running a command or changing a
							file.
						</p>
						<ul className="check-list">
							{[
								"Switch models without leaving the active project or thread.",
								"Use your own API key or point Axle at an OpenAI-compatible endpoint.",
								"Keep project rules in AGENTS.md and require approval for sensitive actions.",
							].map((t) => (
								<li key={t}>
									<Check size={15} />
									{t}
								</li>
							))}
						</ul>
						<Button
							href="/models"
							variant="ghost"
							className="inline-link"
						>
							Explore models and providers
							<ArrowUpRight size={17} />
						</Button>
					</Reveal>
					<Reveal delay={0.1}>
						<Magnetic strength={4}>
							<WorkspaceControlsVisual />
						</Magnetic>
					</Reveal>
				</div>
			</section>
			<section className="demo-section">
				<div className="site-container split-section">
					<Reveal className="demo-visual">
						<WorkflowDemoVisual />
					</Reveal>
					<Reveal delay={0.1} className="demo-copy">
						<div className="section-kicker">
							<span />
							How a request moves
						</div>
						<h2>
							From request.
							<br />
							<span>To reviewable change.</span>
						</h2>
						<p className="split-copy">
							Axle reads the project, works within your approval
							rules, makes the change, runs your checks, and leaves
							the result ready to inspect.
						</p>
						<div className="demo-stages">
							<span>
								<Braces size={16} />
								Understand
							</span>
							<ArrowRight size={13} />
							<span>
								<Code2 size={16} />
								Plan & build
							</span>
							<ArrowRight size={13} />
							<span>
								<Check size={16} />
								Review
							</span>
						</div>
						<Link className="text-link" href="/product">
							See the full workflow
							<ArrowUpRight size={16} />
						</Link>
					</Reveal>
				</div>
			</section>
			<section className="home-section site-container">
				<Reveal>
					<div className="section-kicker">
						<span />
						Bring your whole workflow
					</div>
					<div className="home-section-heading">
						<h2>
							All your context.
							<br />
							<span>Finally, in context.</span>
						</h2>
						<div>
							<p>
								Your work already lives in a few places.
								<br />
								Connect them, and keep the conversation going.
							</p>
							<Link className="text-link" href="/integrations">
								Explore integrations
								<ArrowUpRight size={16} />
							</Link>
						</div>
					</div>
					<HomeIntegrations />
				</Reveal>
			</section>
			<section className="philosophy-section site-container">
				<Reveal>
					<div className="quote-mark" aria-hidden="true">
						“
					</div>
					<blockquote>
						Building something should feel like possibility.
						<br />
						<span>Not like working around your tools.</span>
					</blockquote>
					<p>
						<span className="quote-line" />
						The thinking behind Axle
						<Link
							href="/company"
							aria-label="Read the Axle philosophy"
						>
							<ArrowUpRight size={16} />
						</Link>
					</p>
				</Reveal>
			</section>
			<section className="home-section pricing-teaser-section site-container">
				<Reveal>
					<div className="pricing-teaser hairline">
						<div className="pricing-intro">
							<div className="section-kicker">
								<span />A good place to start
							</div>
							<h2>
								Your next project.
								<br />
								<span>On your terms.</span>
							</h2>
							<p>
								The local workspace is free. Add a paid plan for
								cloud runs,
								<br className="desktop-break" /> more credits,
								and higher limits when you need them.
							</p>
							<Link href="/pricing" className="text-link">
								Find your fit
								<ArrowUpRight size={16} />
							</Link>
						</div>
						<div className="home-pricing-grid">
							<article className="home-plan home-plan-free">
								<div className="home-plan-heading">
									<h3>Free</h3>
									<span className="mono-label">
										Start here
									</span>
								</div>
								<div className="home-plan-price">
									<strong>$0</strong>
									<span>forever</span>
								</div>
								<p>
									The complete local workspace for everyday
									work.
								</p>
								<ul className="check-list">
									<li>
										<Check size={14} />
										Local projects and your API keys
									</li>
									<li>
										<Check size={14} />
										100 Axle credits every day
									</li>
									<li>
										<Check size={14} />
										Up to 2 scheduled tasks
									</li>
								</ul>
								<Button
									href="/download"
									variant="secondary"
									className="home-plan-cta"
								>
									Download free
									<ArrowUpRight size={16} />
								</Button>
							</article>
							<article className="home-plan home-plan-pro">
								<div className="home-plan-heading">
									<h3>Pro</h3>
									<span className="mono-label">
										One-time pass
									</span>
								</div>
								<div className="home-plan-price">
									<strong>$20</strong>
									<span>for 30 days</span>
								</div>
								<p>
									Cloud continuity and more room when the
									work needs to keep moving.
								</p>
								<ul className="check-list">
									<li>
										<Check size={14} />
										Everything in Free
									</li>
									<li>
										<Check size={14} />
										2,000 credits each month
									</li>
									<li>
										<Check size={14} />
										60 cloud hours and 10 GB storage
									</li>
									<li>
										<Check size={14} />
										Up to 50 schedules and 4 workspaces
									</li>
								</ul>
								<Button
									href="/pricing"
									className="home-plan-cta"
								>
									See Pro details
									<ArrowUpRight size={16} />
								</Button>
							</article>
						</div>
					</div>
				</Reveal>
			</section>
			<CTASection />
		</>
	);
}
