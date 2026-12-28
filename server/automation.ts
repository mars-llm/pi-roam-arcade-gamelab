// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Marsmensch <928334+Marsmensch@users.noreply.github.com>
// Session agent inspection, one-shot overnight Auto-Improve dispatch + watchdog, model routing,
// daily context handoff, and opt-in background scheduler for Arcade GameLab.

import {
	agentTool,
	BACKGROUND_CONTEXT,
	type Ctx,
	contribute,
	type FacetHost,
	type PiRoamPrincipal,
	type SessionId,
	ThingsList,
	type WorkspaceId,
} from "@earendil-works/pi-roam/v1";
import type { ModelChoice } from "@earendil-works/pi-roam/v1/harness";
import { ServerRuntime } from "@earendil-works/pi-roam/v1/server";
import { AgentKind, type AgentThingId, SessionControl } from "@earendil-works/pi-roam/v1/sessions";
import {
	analyzeGameHtml,
	classifyModelError,
	sanitizePromptText,
	studioClock,
	summarizePreferences,
} from "../audit.ts";
import {
	ageBandOf,
	type ContextResetResult,
	type ModelApplyResult,
	type OvernightOutcome,
	type OvernightRunResult,
	type RobotId,
	type StudioId,
	StudioKind,
} from "../contract.ts";
import { arcadePlugin } from "../plugin.ts";
import { ArcadeStore } from "../store.ts";
import { activeStudioSettings } from "./external-assets.ts";

const SCHEDULER_INTERVAL_MS = 60_000;

export interface AutomationState {
	disposed: boolean;
}

export function isHostClosedError(err: unknown): boolean {
	if (err == null) return false;
	const msg = err instanceof Error ? err.message : String(err);
	return /host is closed|connection closed|disposed/i.test(msg);
}

export function inScheduleWindow(nowMins: number, targetMins: number, windowMins = 120): boolean {
	return (nowMins - targetMins + 1440) % 1440 < windowMins;
}

/**
 * Computes a stable overnight window key anchored to the window's start date/hour
 * so a 120-minute window starting at 23:00 never flips keys across midnight.
 */
export function overnightWindowKey(timezone: string | undefined, overnightHour: number, now = new Date()): string {
	const clk = studioClock(timezone, now);
	const nowMins = clk.hour * 60 + clk.minute;
	const targetMins = overnightHour * 60;
	const elapsedMins = (nowMins - targetMins + 1440) % 1440;
	const anchorDate = new Date(now.getTime() - elapsedMins * 60_000);
	const anchor = studioClock(timezone, anchorDate);
	return `${anchor.dateKey}@${String(overnightHour).padStart(2, "0")}`;
}

async function inspectSessionAgent(
	runtime: { readonly value: ServerRuntime },
	session: SessionId,
	ctx: Ctx,
): Promise<{
	readonly agentThing: AgentThingId | null;
	readonly runKind: string;
	readonly lastActivityAt: number;
	readonly errorDetail: string;
}> {
	return runtime.value.host.root(async (root) => {
		const ws = session as unknown as WorkspaceId;
		const things = await root.get(ThingsList, { workspace: ws, kind: AgentKind.name, from: "" });
		const w = await things.list.watch(root);
		let agentThing: AgentThingId | null = null;
		try {
			agentThing = (w.value.rows[0]?.thing as AgentThingId | undefined) ?? null;
		} finally {
			await w.stop();
		}
		if (agentThing === null) {
			return { agentThing: null, runKind: "missing", lastActivityAt: 0, errorDetail: "" };
		}
		const agent = await root.get(AgentKind.contract, { workspace: ws, thing: agentThing });
		const mainW = await agent.main.watch(root);
		let mainKey: typeof mainW.value;
		try {
			mainKey = mainW.value;
		} finally {
			await mainW.stop();
		}
		const convW = await agent.conversations.watch(root);
		let mainConv: (typeof convW.value.rows)[number] | undefined;
		try {
			mainConv = convW.value.rows.find((c) => c.conversation === mainKey) ?? convW.value.rows[0];
		} finally {
			await convW.stop();
		}
		const run = mainConv?.run;
		return {
			agentThing,
			runKind: run?.kind ?? "unknown",
			lastActivityAt: mainConv?.lastActivityAt ?? 0,
			errorDetail: run?.kind === "failed" ? (run.detail ?? run.reason) : "",
		};
	}, ctx);
}

export function buildOvernightImprovePrompt({
	dateKey,
	studio,
	robot,
	game,
	title,
	ageBand,
	language,
	likes,
	dislikes,
	auditFindings,
	runtimeErrors,
}: {
	readonly dateKey: string;
	readonly studio: StudioId;
	readonly robot: RobotId;
	readonly game: string;
	readonly title: string;
	readonly ageBand: string;
	readonly language: string;
	readonly likes: readonly string[];
	readonly dislikes: readonly string[];
	readonly auditFindings: readonly string[];
	readonly runtimeErrors: readonly string[];
}): string {
	const safeLikes = likes.map((t) => sanitizePromptText(t, 40)).filter(Boolean);
	const safeDislikes = dislikes.map((t) => sanitizePromptText(t, 40)).filter(Boolean);
	const safeTitle = sanitizePromptText(title, 80).replaceAll('"', "'");
	const safeFindings = auditFindings.slice(0, 6).map((f) => `- ${sanitizePromptText(f, 180)}`);
	const safeErrors = runtimeErrors.slice(0, 4).map((e) => `- ${sanitizePromptText(e, 180)}`);
	const hasIssues = safeFindings.length > 0 || safeErrors.length > 0;
	return [
		`[Arcade GameLab One-Shot Overnight Auto-Improve — ${dateKey}]`,
		`Target game: <game_title>${safeTitle}</game_title> (game id: ${game}).`,
		`Age band: ${ageBand} (UI/summary language: ${language}).`,
		safeLikes.length > 0 ? `Player's favorite tags: ${safeLikes.join(", ")}.` : "",
		safeDislikes.length > 0 ? `Avoid previously disliked tags: ${safeDislikes.join(", ")}.` : "",
		safeErrors.length > 0 ? `Observed runtime errors to fix first:\n${safeErrors.join("\n")}` : "",
		safeFindings.length > 0 ? `Automated audit & fairness findings to fix first:\n${safeFindings.join("\n")}` : "",
		hasIssues
			? "Task: FIRST resolve every listed runtime error and fairness/softlock finding cleanly at the root (e.g. ammo regeneration or arena refills, fair 2D hitboxes, I-frames + knockback, responsive floor, telegraphed boss attacks), THEN add one cohesive kid-friendly polish or gameplay improvement."
			: "Task: Read the game first and audit it for any player-frustration or softlock traps (finite ammo without regeneration/refill, unreachable jumps, missing enemy HP/hit feedback, unfair stunlocks, or missing checkpoints on long levels). Fix any real fairness issue you find and add EXACTLY ONE joyful, high-impact gameplay feature (power-up, bonus mode, mini-boss, secret, or visual/audio polish).",
		"Keep 60 FPS, strict sandbox safety (no localStorage/network), and zero personal names.",
		"Do NOT call open during overnight Auto-Improve — leave the robot face visible so the player sees the morning upgrade banner first.",
		`After updating the game, call ${agentTool(StudioKind.name, "propose-upgrade")} with studio "${studio}", robot "${robot}", game "${game}", gameTitle "${safeTitle}", a short featureTitle in ${language}, a 1-sentence featureSummary in ${language}, and 2-4 featureTags.`,
	]
		.filter(Boolean)
		.join("\n");
}

export async function dispatchOvernightUpgrades(
	runtime: { readonly value: ServerRuntime },
	studio: StudioId,
	watchdogs: Set<ReturnType<typeof setTimeout>>,
	ctx: Ctx,
	allowedRobots?: ReadonlySet<RobotId>,
	state: AutomationState = { disposed: false },
): Promise<OvernightRunResult> {
	if (state.disposed) return { dateKey: "", dispatched: [], skipped: [] };
	const store = await ctx.get(ArcadeStore, {});
	const studioRow = (await store.studios.one.page({ studio }, 1, ctx)).items[0];
	const schedule = studioRow?.settings.schedule;
	const clk = studioClock(schedule?.timezone);
	const windowKey = overnightWindowKey(schedule?.timezone, schedule?.overnightHour ?? 2);

	// Projected query: zero `html` or `previous` columns read on every 60s tick!
	const armedMeta = (await store.gameMeta.armed.page({}, 200, ctx)).items.filter((g) => {
		if (allowedRobots !== undefined && !allowedRobots.has(g.robot)) return false;
		if (g.lastRunDateKey === windowKey && (g.lastRunOutcome === "dispatched" || g.lastRunOutcome === "succeeded")) {
			return false;
		}
		return true;
	});
	if (armedMeta.length === 0) return { dateKey: clk.dateKey, dispatched: [], skipped: [] };

	const allRobots = (await store.robots.all.page({}, 100, ctx)).items;
	const robotById = new Map(allRobots.map((r) => [r.robot, r]));
	const allPrefs = (await store.preferences.ofStudio.page({ studio }, 200, ctx)).items;
	const dispatched: string[] = [];
	const skipped: string[] = [];

	for (const meta of armedMeta) {
		if (state.disposed) break;
		const r = robotById.get(meta.robot);
		if (!r || !r.session) continue;

		// Atomic claim: prevents concurrent scheduler + manual double-dispatch and captures full pre-upgrade snapshot.
		const claim = await store.claimOvernightRun({ studio, robot: r.robot, game: meta.game, windowKey }, ctx);
		if (!claim.claimed) {
			skipped.push(`${meta.title} (${claim.reason})`);
			continue;
		}

		const { likes, dislikes } = summarizePreferences(
			allPrefs.filter((p) => p.robot === r.robot),
			5,
			4,
		);
		const band = ageBandOf(r.settings.age);
		const [currentPage, existingErrors] = await Promise.all([
			store.page({ robot: r.robot, game: meta.game }, ctx),
			store.errors({ robot: r.robot, game: meta.game }, ctx),
		]);
		const auditFindings =
			currentPage && studioRow
				? analyzeGameHtml(currentPage.html, studioRow.settings).findings.filter(
						(f) => !f.includes("Blocked personal term"),
					)
				: [];
		const prompt = buildOvernightImprovePrompt({
			dateKey: clk.dateKey,
			studio,
			robot: r.robot,
			game: meta.game,
			title: meta.title,
			ageBand: band,
			language: r.settings.language,
			likes,
			dislikes,
			auditFindings,
			runtimeErrors: existingErrors,
		});

		try {
			await store.clearErrors({ robot: r.robot, game: meta.game }, ctx);
			await runtime.value.host.root(async (root) => {
				const ctrl = await root.get(SessionControl, { session: r.session as SessionId });
				await ctrl.send(
					{
						text: prompt,
						author: { kind: "plugin", plugin: arcadePlugin.name, name: "Arcade Auto-Improve" },
						whenBusy: "followUp",
						requestId: `overnight-${windowKey}-${meta.game}`,
					},
					root,
				);
			}, ctx);
			dispatched.push(`${meta.title} (${r.settings.child})`);

			const scheduleWatchdog = (attempt: number, delayMs: number) => {
				if (state.disposed) return;
				const wd = setTimeout(() => {
					watchdogs.delete(wd);
					if (state.disposed) return;
					void runtime.value.host
						.root(async (root) => {
							if (state.disposed) return;
							const st = await root.get(ArcadeStore, {});
							const upgradesPage = (await st.upgrades.ofStudio.page({ studio }, 200, root)).items;
							const pendingUpgrade = upgradesPage.find(
								(u) => u.robot === r.robot && u.game === meta.game && u.status === "pending",
							);
							const errs = await st.errors({ robot: r.robot, game: meta.game }, root);
							if (errs.length > 0) {
								if (pendingUpgrade !== undefined) {
									await st
										.decideUpgrade(
											{ studio, robot: r.robot, upgrade: pendingUpgrade.upgrade, keep: false },
											root,
										)
										.catch(() => {});
								} else {
									await st.restoreOvernightSnapshot({ robot: r.robot, game: meta.game }, root).catch(() => {});
								}
								await st.recordOvernightRun(
									{
										robot: r.robot,
										game: meta.game,
										dateKey: windowKey,
										outcome: "failed_error",
										note: `Auto-reverted broken overnight upgrade: ${errs[0]!.slice(0, 140)}`,
										disarm: true,
									},
									root,
								);
								return;
							}
							if (pendingUpgrade !== undefined) return;
							const info = await inspectSessionAgent(runtime, r.session as SessionId, root);
							if (info.runKind === "busy") {
								if (attempt < 3 && !state.disposed) {
									scheduleWatchdog(attempt + 1, 2 * 60_000);
								} else {
									await st.recordOvernightRun(
										{
											robot: r.robot,
											game: meta.game,
											dateKey: windowKey,
											outcome: "failed_error",
											note: "Overnight run timed out while still busy",
											disarm: true,
										},
										root,
									);
								}
								return;
							}
							if (info.runKind === "failed") {
								const c = classifyModelError(info.errorDetail);
								const outcome: OvernightOutcome =
									c.code === "credits_depleted"
										? "failed_credits"
										: c.code === "rate_limited"
											? "failed_rate_limit"
											: "failed_error";
								await st.reportProviderError({ studio, robot: r.robot, detail: info.errorDetail }, root);
								await st.recordOvernightRun(
									{
										robot: r.robot,
										game: meta.game,
										dateKey: windowKey,
										outcome,
										note: c.parent.en,
										disarm: true,
									},
									root,
								);
							} else if (info.runKind === "idle" || info.runKind === "unknown" || info.runKind === "missing") {
								await st.recordOvernightRun(
									{
										robot: r.robot,
										game: meta.game,
										dateKey: windowKey,
										outcome: "failed_error",
										note:
											info.runKind === "idle"
												? "Overnight run finished without proposing an upgrade"
												: `Overnight agent unavailable (${info.runKind})`,
										disarm: true,
									},
									root,
								);
							}
						}, BACKGROUND_CONTEXT)
						.catch((err) => {
							if (isHostClosedError(err)) {
								state.disposed = true;
								for (const t of watchdogs) clearTimeout(t);
								watchdogs.clear();
								return;
							}
							console.warn("arcade.gamelab overnight watchdog error:", err);
						});
				}, delayMs);
				wd.unref?.();
				watchdogs.add(wd);
			};
			scheduleWatchdog(0, 4 * 60_000);
		} catch (err) {
			if (isHostClosedError(err)) {
				state.disposed = true;
				break;
			}
			const msg = err instanceof Error ? err.message : String(err);
			await store
				.recordOvernightRun(
					{
						robot: r.robot,
						game: meta.game,
						dateKey: windowKey,
						outcome: "failed_error",
						note: msg.slice(0, 200),
						disarm: true,
					},
					ctx,
				)
				.catch(() => {});
			skipped.push(`${meta.title} (${msg.slice(0, 80)})`);
		}
	}
	return { dateKey: clk.dateKey, dispatched, skipped };
}

export async function applyModelRoutingToLabs(
	runtime: { readonly value: ServerRuntime },
	studio: StudioId,
	ctx: Ctx,
	allowedRobots?: ReadonlySet<RobotId>,
): Promise<ModelApplyResult> {
	const store = await ctx.get(ArcadeStore, {});
	const studioRow = (await store.studios.one.page({ studio }, 1, ctx)).items[0];
	const routing = studioRow?.settings.modelRouting;
	if (!routing?.provider || !routing?.robotModel) {
		return { updated: [], skipped: ["modelRouting.provider or robotModel is blank (inheriting defaults)"] };
	}
	const choice = {
		provider: routing.provider,
		model: routing.robotModel,
		thinking: routing.robotThinking,
	} as unknown as ModelChoice;
	const allRobots = (await store.robots.all.page({}, 100, ctx)).items;
	const updated: string[] = [];
	const skipped: string[] = [];
	for (const r of allRobots) {
		if (allowedRobots !== undefined && !allowedRobots.has(r.robot)) continue;
		if (!r.session) {
			skipped.push(`${r.settings.child} (no session)`);
			continue;
		}
		try {
			await runtime.value.host.root(async (root) => {
				const info = await inspectSessionAgent(runtime, r.session as SessionId, root);
				if (info.agentThing === null) throw new Error("no agent");
				const agent = await root.get(AgentKind.contract, {
					workspace: r.session as unknown as WorkspaceId,
					thing: info.agentThing,
				});
				if (!agent.setModel) throw new Error("setModel unavailable");
				await agent.setModel({ model: choice }, root);
			}, ctx);
			updated.push(`${r.settings.child} -> ${routing.robotModel}`);
		} catch (err) {
			skipped.push(`${r.settings.child} (${err instanceof Error ? err.message : String(err)})`);
		}
	}
	return { updated, skipped };
}

export async function resetLabContexts(
	runtime: { readonly value: ServerRuntime },
	_studio: StudioId,
	filterRobot: RobotId | undefined,
	ctx: Ctx,
	allowedRobots?: ReadonlySet<RobotId>,
): Promise<ContextResetResult> {
	const store = await ctx.get(ArcadeStore, {});
	const allRobots = (await store.robots.all.page({}, 100, ctx)).items;
	const reset: string[] = [];
	const skipped: string[] = [];
	for (const r of allRobots) {
		if (filterRobot !== undefined && r.robot !== filterRobot) continue;
		if (allowedRobots !== undefined && !allowedRobots.has(r.robot)) continue;
		if (!r.session) {
			skipped.push(`${r.settings.child} (no session)`);
			continue;
		}
		try {
			const info = await inspectSessionAgent(runtime, r.session as SessionId, ctx);
			if (info.runKind === "busy") {
				skipped.push(`${r.settings.child} (busy)`);
				continue;
			}
			const gamesCount = (await store.gameMeta.ofRobot.page({ robot: r.robot }, 200, ctx)).items.length;
			const summary = `[Arcade GameLab Zero-Loss Daily Fresh Context] Start a clean conversation context for ${r.settings.robot} (${gamesCount} games stored safely in ArcadeStore).`;
			await runtime.value.host.root(async (root) => {
				const ctrl = await root.get(SessionControl, { session: r.session as SessionId });
				await ctrl.send(
					{
						text: summary,
						author: { kind: "plugin", plugin: arcadePlugin.name, name: "Arcade Context Reset" },
						whenBusy: "followUp",
						requestId: `reset-${Date.now()}-${r.robot}`,
					},
					root,
				);
			}, ctx);
			reset.push(r.settings.child);
		} catch (err) {
			skipped.push(`${r.settings.child} (${err instanceof Error ? err.message : String(err)})`);
		}
	}
	return { reset, skipped };
}

/** Registers the opt-in background scheduler for overnight Auto-Improve and daily context handoff. */
export function serveScheduler(
	host: FacetHost<PiRoamPrincipal>,
	watchdogs: Set<ReturnType<typeof setTimeout>>,
	state: AutomationState = { disposed: false },
): void {
	contribute(host, arcadePlugin.id("scheduler"), (self) => {
		const runtime = self.registry(ServerRuntime);
		let inFlight = false;
		const lastResetDateByRobot = new Map<RobotId, string>();
		const shutdown = () => {
			if (state.disposed) return;
			state.disposed = true;
			clearInterval(timer);
			for (const wd of watchdogs) clearTimeout(wd);
			watchdogs.clear();
		};
		const timer = setInterval(() => {
			if (state.disposed || inFlight) return;
			inFlight = true;
			void runtime.value.host
				.root(async (root) => {
					if (state.disposed) return;
					const { studioId, settings } = await activeStudioSettings(root);
					if (studioId === null || state.disposed) return;
					const { schedule } = settings;
					if (!schedule.overnightEnabled && !schedule.dailyResetEnabled) return;
					const clk = studioClock(schedule.timezone);
					const nowMins = clk.hour * 60 + clk.minute;
					const overnightTarget = schedule.overnightHour * 60;
					if (schedule.overnightEnabled && inScheduleWindow(nowMins, overnightTarget)) {
						await dispatchOvernightUpgrades(runtime, studioId, watchdogs, root, undefined, state);
					}
					if (state.disposed) return;
					const resetTarget = schedule.dailyResetHour * 60 + schedule.dailyResetMinute;
					if (schedule.dailyResetEnabled && inScheduleWindow(nowMins, resetTarget)) {
						const store = await root.get(ArcadeStore, {});
						const allRobots = (await store.robots.all.page({}, 100, root)).items;
						const activeIds = new Set(allRobots.map((r) => r.robot));
						for (const id of lastResetDateByRobot.keys()) {
							if (!activeIds.has(id)) lastResetDateByRobot.delete(id);
						}
						const dueRobots = new Set(
							allRobots.filter((r) => lastResetDateByRobot.get(r.robot) !== clk.dateKey).map((r) => r.robot),
						);
						if (dueRobots.size > 0 && !state.disposed) {
							const res = await resetLabContexts(runtime, studioId, undefined, root, dueRobots);
							const resetNames = new Set(res.reset);
							for (const r of allRobots) {
								if (dueRobots.has(r.robot) && resetNames.has(r.settings.child)) {
									lastResetDateByRobot.set(r.robot, clk.dateKey);
								}
							}
						}
					}
				}, BACKGROUND_CONTEXT)
				.catch((err) => {
					if (isHostClosedError(err)) {
						shutdown();
						return;
					}
					console.warn("arcade.gamelab scheduler tick error:", err);
				})
				.finally(() => {
					inFlight = false;
				});
		}, SCHEDULER_INTERVAL_MS);
		timer.unref?.();
		return shutdown;
	});
}
