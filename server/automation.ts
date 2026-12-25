// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Marsmensch <928334+Marsmensch@users.noreply.github.com>
// Session agent inspection, one-shot overnight Auto-Improve dispatch + watchdog, model routing,
// daily context handoff, and opt-in background scheduler for Arcade GameLab.

import {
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
import { classifyModelError, sanitizePromptText, studioClock, summarizePreferences } from "../audit.ts";
import {
	ageBandOf,
	type ContextResetResult,
	type ModelApplyResult,
	type OvernightOutcome,
	type OvernightRunResult,
	type RobotId,
	type StudioId,
} from "../contract.ts";
import { arcadePlugin } from "../plugin.ts";
import { ArcadeStore } from "../store.ts";
import { activeStudioSettings } from "./external-assets.ts";

const SCHEDULER_INTERVAL_MS = 60_000;
const overnightInFlight = new Set<string>();

function inScheduleWindow(nowMins: number, targetMins: number, windowMins = 120): boolean {
	return (nowMins - targetMins + 1440) % 1440 < windowMins;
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

export async function dispatchOvernightUpgrades(
	runtime: { readonly value: ServerRuntime },
	studio: StudioId,
	watchdogs: Set<ReturnType<typeof setTimeout>>,
	ctx: Ctx,
	allowedRobots?: ReadonlySet<RobotId>,
): Promise<OvernightRunResult> {
	const store = await ctx.get(ArcadeStore, {});
	const studioRow = (await store.studios.one.page({ studio }, 1, ctx)).items[0];
	const { dateKey } = studioClock(studioRow?.settings.schedule.timezone);

	// Fast-path: avoid loading a full multi-table snapshot every 60s when zero games are armed!
	const allArmed = await store.armedGamesForOvernight({ dateKey }, ctx);
	const armed = allowedRobots === undefined ? allArmed : allArmed.filter((item) => allowedRobots.has(item.robot));
	if (armed.length === 0) return { dateKey, dispatched: [], skipped: [] };

	const snap = await store.snapshot({ studio }, ctx);
	const dispatched: string[] = [];
	const skipped: string[] = [];

	for (const item of armed) {
		const lockKey = `${item.robot}:${item.game}`;
		if (overnightInFlight.has(lockKey)) {
			skipped.push(`${item.title} (already dispatching)`);
			continue;
		}
		const hasPending = snap.upgrades.some(
			(u) => u.robot === item.robot && u.game === item.game && u.status === "pending",
		);
		if (hasPending) {
			skipped.push(`${item.title} (pending upgrade awaiting review)`);
			continue;
		}
		overnightInFlight.add(lockKey);
		const { likes, dislikes } = summarizePreferences(
			snap.preferences.filter((p) => p.robot === item.robot),
			5,
			4,
		);
		const safeLikes = likes.map((t) => sanitizePromptText(t, 40)).filter(Boolean);
		const safeDislikes = dislikes.map((t) => sanitizePromptText(t, 40)).filter(Boolean);
		const band = ageBandOf(item.age);
		const safeTitle = sanitizePromptText(item.title, 80).replaceAll('"', "'");
		const prompt = [
			`[Arcade GameLab One-Shot Overnight Auto-Improve — ${dateKey}]`,
			`Target game: <game_title>${safeTitle}</game_title> (game id: ${item.game}).`,
			`Age band: ${band} (UI/summary language: ${item.language}).`,
			safeLikes.length > 0 ? `Player's favorite tags: ${safeLikes.join(", ")}.` : "",
			safeDislikes.length > 0 ? `Avoid previously disliked tags: ${safeDislikes.join(", ")}.` : "",
			"Task: Add EXACTLY ONE joyful, high-impact gameplay feature (power-up, bonus mode, mini-boss, secret, or visual/audio polish) to this existing game.",
			"Keep 60 FPS, strict sandbox safety (no localStorage/network), and zero personal names.",
			`After updating the game, call arcade__gamelab__studio__propose-upgrade with studio "${studio}", robot "${item.robot}", game "${item.game}", gameTitle "${safeTitle}", a short featureTitle in ${item.language}, a 1-sentence featureSummary in ${item.language}, and 2-4 featureTags.`,
		]
			.filter(Boolean)
			.join("\n");

		try {
			const beforePage = await store.page({ robot: item.robot, game: item.game }, ctx);
			const beforeHtml = beforePage?.html ?? "";
			await store.clearErrors({ robot: item.robot, game: item.game }, ctx);
			await runtime.value.host.root(async (root) => {
				const ctrl = await root.get(SessionControl, { session: item.session as SessionId });
				await ctrl.send(
					{
						text: prompt,
						author: { kind: "plugin", plugin: arcadePlugin.name, name: "Arcade Auto-Improve" },
						whenBusy: "followUp",
						requestId: `overnight-${dateKey}-${item.game}`,
					},
					root,
				);
			}, ctx);
			await store.recordOvernightRun(
				{
					robot: item.robot,
					game: item.game,
					dateKey,
					outcome: "dispatched",
					note: `Dispatched (${dateKey})`,
					disarm: false,
				},
				ctx,
			);
			dispatched.push(`${item.title} (${item.child})`);

			const scheduleWatchdog = (attempt: number, delayMs: number) => {
				const wd = setTimeout(() => {
					watchdogs.delete(wd);
					void runtime.value.host
						.root(async (root) => {
							const st = await root.get(ArcadeStore, {});
							const curSnap = await st.snapshot({ studio }, root);
							const pendingUpgrade = curSnap.upgrades.find(
								(u) => u.robot === item.robot && u.game === item.game && u.status === "pending",
							);
							const errs = await st.errors({ robot: item.robot, game: item.game }, root);
							if (errs.length > 0) {
								const afterPage = await st.page({ robot: item.robot, game: item.game }, root);
								if (afterPage !== null && afterPage.html !== beforeHtml) {
									await st.undoGame({ robot: item.robot, game: item.game }, root).catch(() => {});
								}
								if (pendingUpgrade !== undefined) {
									await st
										.decideUpgrade(
											{ studio, robot: item.robot, upgrade: pendingUpgrade.upgrade, keep: false },
											root,
										)
										.catch(() => {});
								}
								await st.recordOvernightRun(
									{
										robot: item.robot,
										game: item.game,
										dateKey,
										outcome: "failed_error",
										note: `Auto-reverted broken overnight upgrade: ${errs[0]!.slice(0, 140)}`,
										disarm: true,
									},
									root,
								);
								return;
							}
							if (pendingUpgrade !== undefined) return;
							const info = await inspectSessionAgent(runtime, item.session as SessionId, root);
							if (info.runKind === "busy") {
								if (attempt < 3) {
									scheduleWatchdog(attempt + 1, 2 * 60_000);
								} else {
									await st.recordOvernightRun(
										{
											robot: item.robot,
											game: item.game,
											dateKey,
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
								await st.reportProviderError({ studio, robot: item.robot, detail: info.errorDetail }, root);
								await st.recordOvernightRun(
									{ robot: item.robot, game: item.game, dateKey, outcome, note: c.parent.en, disarm: true },
									root,
								);
							} else if (info.runKind === "idle") {
								await st.recordOvernightRun(
									{
										robot: item.robot,
										game: item.game,
										dateKey,
										outcome: "failed_error",
										note: "Overnight run finished without proposing an upgrade",
										disarm: true,
									},
									root,
								);
							}
						}, BACKGROUND_CONTEXT)
						.catch((err) => console.warn("arcade.gamelab overnight watchdog error:", err));
				}, delayMs);
				wd.unref?.();
				watchdogs.add(wd);
			};
			scheduleWatchdog(0, 4 * 60_000);
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			await store.recordOvernightRun(
				{
					robot: item.robot,
					game: item.game,
					dateKey,
					outcome: "failed_error",
					note: msg.slice(0, 200),
					disarm: true,
				},
				ctx,
			);
			skipped.push(`${item.title} (${msg.slice(0, 80)})`);
		} finally {
			overnightInFlight.delete(lockKey);
		}
	}
	return { dateKey, dispatched, skipped };
}

export async function applyModelRoutingToLabs(
	runtime: { readonly value: ServerRuntime },
	studio: StudioId,
	ctx: Ctx,
	allowedRobots?: ReadonlySet<RobotId>,
): Promise<ModelApplyResult> {
	const store = await ctx.get(ArcadeStore, {});
	const snap = await store.snapshot({ studio }, ctx);
	const routing = snap.settings.modelRouting;
	if (!routing.provider || !routing.robotModel) {
		return { updated: [], skipped: ["modelRouting.provider or robotModel is blank (inheriting defaults)"] };
	}
	const choice = {
		provider: routing.provider,
		model: routing.robotModel,
		thinking: routing.robotThinking,
	} as unknown as ModelChoice;
	const updated: string[] = [];
	const skipped: string[] = [];
	for (const lab of snap.labs) {
		if (allowedRobots !== undefined && !allowedRobots.has(lab.robot)) continue;
		if (!lab.session) {
			skipped.push(`${lab.child} (no session)`);
			continue;
		}
		try {
			await runtime.value.host.root(async (root) => {
				const info = await inspectSessionAgent(runtime, lab.session as SessionId, root);
				if (info.agentThing === null) throw new Error("no agent");
				const agent = await root.get(AgentKind.contract, {
					workspace: lab.session as unknown as WorkspaceId,
					thing: info.agentThing,
				});
				if (!agent.setModel) throw new Error("setModel unavailable");
				await agent.setModel({ model: choice }, root);
			}, ctx);
			updated.push(`${lab.child} -> ${routing.robotModel}`);
		} catch (err) {
			skipped.push(`${lab.child} (${err instanceof Error ? err.message : String(err)})`);
		}
	}
	return { updated, skipped };
}

export async function resetLabContexts(
	runtime: { readonly value: ServerRuntime },
	studio: StudioId,
	filterRobot: RobotId | undefined,
	ctx: Ctx,
	allowedRobots?: ReadonlySet<RobotId>,
): Promise<ContextResetResult> {
	const store = await ctx.get(ArcadeStore, {});
	const snap = await store.snapshot({ studio }, ctx);
	const reset: string[] = [];
	const skipped: string[] = [];
	for (const lab of snap.labs) {
		if (filterRobot !== undefined && lab.robot !== filterRobot) continue;
		if (allowedRobots !== undefined && !allowedRobots.has(lab.robot)) continue;
		if (!lab.session) {
			skipped.push(`${lab.child} (no session)`);
			continue;
		}
		try {
			const info = await inspectSessionAgent(runtime, lab.session as SessionId, ctx);
			if (info.runKind === "busy") {
				skipped.push(`${lab.child} (busy)`);
				continue;
			}
			const summary = `[Arcade GameLab Zero-Loss Daily Fresh Context] Start a clean conversation context for ${lab.robotName} (${lab.gamesCount} games stored safely in ArcadeStore).`;
			await runtime.value.host.root(async (root) => {
				const ctrl = await root.get(SessionControl, { session: lab.session as SessionId });
				await ctrl.send(
					{
						text: summary,
						author: { kind: "plugin", plugin: arcadePlugin.name, name: "Arcade Context Reset" },
						whenBusy: "followUp",
						requestId: `reset-${Date.now()}-${lab.robot}`,
					},
					root,
				);
			}, ctx);
			reset.push(lab.child);
		} catch (err) {
			skipped.push(`${lab.child} (${err instanceof Error ? err.message : String(err)})`);
		}
	}
	return { reset, skipped };
}

/** Registers the opt-in background scheduler for overnight Auto-Improve and daily context handoff. */
export function serveScheduler(host: FacetHost<PiRoamPrincipal>, watchdogs: Set<ReturnType<typeof setTimeout>>): void {
	contribute(host, arcadePlugin.id("scheduler"), (self) => {
		const runtime = self.registry(ServerRuntime);
		let inFlight = false;
		const lastResetDateByRobot = new Map<RobotId, string>();
		const timer = setInterval(() => {
			if (inFlight) return;
			inFlight = true;
			void runtime.value.host
				.root(async (root) => {
					const { studioId, settings } = await activeStudioSettings(root);
					if (studioId === null) return;
					const { schedule } = settings;
					if (!schedule.overnightEnabled && !schedule.dailyResetEnabled) return;
					const clk = studioClock(schedule.timezone);
					const nowMins = clk.hour * 60 + clk.minute;
					const overnightTarget = schedule.overnightHour * 60;
					if (schedule.overnightEnabled && inScheduleWindow(nowMins, overnightTarget)) {
						await dispatchOvernightUpgrades(runtime, studioId, watchdogs, root);
					}
					const resetTarget = schedule.dailyResetHour * 60 + schedule.dailyResetMinute;
					if (schedule.dailyResetEnabled && inScheduleWindow(nowMins, resetTarget)) {
						const store = await root.get(ArcadeStore, {});
						const allRobots = (await store.robots.all.page({}, 100, root)).items;
						const activeIds = new Set(allRobots.map((r) => r.robot));
						for (const id of lastResetDateByRobot.keys()) {
							if (!activeIds.has(id)) lastResetDateByRobot.delete(id);
						}
						for (const r of allRobots) {
							if (lastResetDateByRobot.get(r.robot) === clk.dateKey) continue;
							const res = await resetLabContexts(runtime, studioId, r.robot, root);
							if (res.reset.length > 0) {
								lastResetDateByRobot.set(r.robot, clk.dateKey);
							}
						}
					}
				}, BACKGROUND_CONTEXT)
				.catch((err) => console.warn("arcade.gamelab scheduler tick error:", err))
				.finally(() => {
					inFlight = false;
				});
		}, SCHEDULER_INTERVAL_MS);
		timer.unref?.();
		return () => {
			clearInterval(timer);
			for (const wd of watchdogs) clearTimeout(wd);
			watchdogs.clear();
		};
	});
}
