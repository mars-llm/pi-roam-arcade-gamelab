// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Marsmensch <928334+Marsmensch@users.noreply.github.com>
// `StudioKind` thing server for Arcade GameLab with strict per-lab isolation on BOTH RPC methods AND live list streams.

import {
	type CallerKey,
	type Context,
	type Ctx,
	callerKeyOf,
	type FacetHost,
	type FollowAttachment,
	type FollowObserver,
	forbidden,
	type Host,
	invalid,
	type JsonValue,
	PI_WORKSPACE,
	type PiRoamPrincipal,
	type Reference,
	type RefState,
	ThingsList,
	type Watchable,
	Workspace,
	type WorkspaceId,
	withCancel,
} from "@earendil-works/pi-roam/v1";
import { Gives, ServerRuntime, thingServer } from "@earendil-works/pi-roam/v1/server";
import { analyzeGameHtml, prepareExportHtml, safeLocalAssetRel } from "../audit.ts";
import {
	FORGE_PATH,
	HEALTHY_STUDIO,
	type PipelineSettings,
	type RobotId,
	type StudioId,
	StudioKind,
} from "../contract.ts";
import { forgePixelAsset } from "../pixel-forge.ts";
import { validateGameHtmlOnServer } from "../server-validator.ts";
import { collectPrivacyNames } from "../store/mappers.ts";
import { ArcadeStore } from "../store.ts";
import {
	type AutomationState,
	applyModelRoutingToLabs,
	dispatchOvernightUpgrades,
	resetLabContexts,
} from "./automation.ts";
import { externalAssetRootFromApi, FALLBACK_STUDIO_SETTINGS } from "./external-assets.ts";
import { FORGED_PNG_NAME_RE, safeOutboundRequest } from "./http-utils.ts";

function redactStudioSettings(settings: PipelineSettings): PipelineSettings {
	return {
		...settings,
		privacyBlocklist: [],
		sidecars: {
			assetApiUrl: "",
			assetBaseUrl: settings.sidecars.assetApiUrl.trim() ? settings.sidecars.assetBaseUrl : "",
		},
	};
}

type RobotTarget = { readonly robot: RobotId; readonly workspace: WorkspaceId };
type GivesRef = Reference<typeof Gives>;
type GivesAnswers = Readonly<Record<string, { readonly ticks: readonly string[] } | undefined>>;
type AnswersWatch = Awaited<ReturnType<GivesRef["answers"]["watch"]>>;
type StateWatch = Awaited<ReturnType<GivesRef["state"]["watch"]>>;
type TargetsWatch = Awaited<ReturnType<Watchable<readonly RobotTarget[]>["watch"]>>;

const EMPTY_ANSWERS: GivesAnswers = {};
const NO_ROBOTS: RobotId[] = [];

function sameRobotIds(a: readonly RobotId[], b: readonly RobotId[]): boolean {
	if (a.length !== b.length) return false;
	for (let i = 0; i < a.length; i++) {
		if (a[i] !== b[i]) return false;
	}
	return true;
}

/**
 * Tracks live per-workspace `Gives` answers for one person caller across all candidate robot workspaces
 * (including child `Lab` workspaces when Studio is held at `PI_WORKSPACE` or a parent workspace),
 * disposing removed workspaces cleanly and failing closed to empty answers on error/end.
 */
export class PersonRobotAccess {
	readonly #host: Host<PiRoamPrincipal>;
	readonly #targets: Watchable<readonly RobotTarget[]>;
	readonly #callerKey: CallerKey;
	readonly #observer: FollowObserver<unknown>;
	readonly #held = new Map<WorkspaceId, HeldWorkspaceGives>();
	#robots: readonly RobotTarget[] = [];
	#told: RobotId[] = NO_ROBOTS;
	#changing: Promise<void> = Promise.resolve();
	#context: Context | undefined;
	#attached = false;
	#stopped = false;
	#targetsClosed = false;

	constructor(
		host: Host<PiRoamPrincipal>,
		targets: Watchable<readonly RobotTarget[]>,
		callerKey: CallerKey,
		observer: FollowObserver<unknown>,
	) {
		this.#host = host;
		this.#targets = targets;
		this.#callerKey = callerKey;
		this.#observer = observer;
	}

	async attach(parent: Context): Promise<FollowAttachment<RobotId[]>> {
		const { context, cancel } = withCancel(parent);
		this.#context = context;
		let targetsWatch: TargetsWatch | undefined;
		const detach = () => {
			this.#stopped = true;
			cancel();
			void targetsWatch?.stop();
			for (const held of this.#held.values()) held.release();
			this.#held.clear();
		};
		try {
			targetsWatch = await this.#targets.watch(context);
			await this.#take(targetsWatch.value);
			if (this.#stopped) {
				detach();
				return { value: NO_ROBOTS, detach: () => {} };
			}
			this.#told = this.#allowed();
			this.#attached = true;
			const failClosed = () => {
				if (this.#targetsClosed || this.#stopped) return;
				this.#targetsClosed = true;
				this.#robots = [];
				for (const held of this.#held.values()) held.release();
				this.#held.clear();
				this.#tell();
			};
			targetsWatch.start(async (call) => {
				if (this.#targetsClosed || this.#stopped) return;
				if (call.kind === "value") this.#change(call.value);
				else failClosed();
			});
			void targetsWatch.closed.then(
				() => failClosed(),
				() => failClosed(),
			);
			return { value: this.#told, detach };
		} catch (error) {
			detach();
			throw error;
		}
	}

	#change(next: readonly RobotTarget[]): void {
		this.#changing = this.#changing
			.then(async () => {
				if (this.#stopped || this.#targetsClosed) return;
				await this.#take(next);
				if (this.#stopped || this.#targetsClosed) return;
				this.#tell();
			})
			.catch(() => {});
	}

	async #take(robots: readonly RobotTarget[]): Promise<void> {
		if (this.#stopped || this.#targetsClosed) return;
		this.#robots = robots;
		const workspaces = new Set(robots.map((r) => r.workspace));
		const added: HeldWorkspaceGives[] = [];
		for (const ws of workspaces) {
			if (this.#held.has(ws)) continue;
			const held = new HeldWorkspaceGives(this.#host, ws, this.#callerKey, () => this.#tell(), this.#context!);
			this.#held.set(ws, held);
			added.push(held);
		}
		if (added.length > 0) await Promise.all(added.map((h) => h.settled));
		if (this.#stopped || this.#targetsClosed) {
			for (const held of added) held.release();
			for (const [ws, held] of this.#held) {
				if (added.includes(held)) this.#held.delete(ws);
			}
			return;
		}
		for (const [ws, held] of this.#held) {
			if (workspaces.has(ws)) continue;
			held.release();
			this.#held.delete(ws);
		}
	}

	#tell(): void {
		if (!this.#attached || this.#stopped) return;
		const next = this.#allowed();
		if (sameRobotIds(this.#told, next)) return;
		this.#told = next;
		this.#observer.advance({ kind: "value", value: next, ops: [["r", next]], retired: false }, this.#context!);
	}

	#allowed(): RobotId[] {
		const allowed = new Set<RobotId>();
		for (const r of this.#robots) {
			const answers = this.#held.get(r.workspace)?.answers;
			if (answers !== undefined && Object.hasOwn(answers, r.robot) && answers[r.robot]?.ticks.includes("play")) {
				allowed.add(r.robot);
			}
		}
		return allowed.size === 0 ? NO_ROBOTS : [...allowed].sort();
	}
}

export class HeldWorkspaceGives {
	answers: GivesAnswers = EMPTY_ANSWERS;
	readonly settled: Promise<void>;
	readonly #ref: GivesRef;
	readonly #changed: () => void;
	readonly #settle: () => void;
	#answersWatch: AnswersWatch | undefined;
	#stateWatch: StateWatch | undefined;
	#answersClosed = false;
	#stateFailed = false;
	#failed = false;
	#released = false;

	constructor(
		host: Host<PiRoamPrincipal>,
		workspace: WorkspaceId,
		callerKey: CallerKey,
		changed: () => void,
		context: Context,
	) {
		this.#ref = host.hold(Gives, { workspace, callerKey }, context, { follow: "all" });
		this.#changed = changed;
		const settled = Promise.withResolvers<void>();
		this.settled = settled.promise;
		this.#settle = settled.resolve;
		void this.#followState(context);
		void this.#followAnswers(context);
	}

	release(): void {
		this.#released = true;
		this.#settle();
		void this.#answersWatch?.stop();
		void this.#stateWatch?.stop();
		this.#ref.release();
	}

	#closeAnswersWatch(): void {
		this.#answersClosed = true;
		this.#answersWatch = undefined;
		this.#failed = true;
		this.#set(EMPTY_ANSWERS);
	}

	async #followState(context: Context): Promise<void> {
		try {
			const watch = await this.#ref.state.watch(context);
			if (this.#released) {
				await watch.stop();
				return;
			}
			this.#stateWatch = watch;
			this.#onState(watch.value);
			watch.start(async (call) => {
				if (call.kind === "value") {
					this.#onState(call.value);
				} else {
					this.#stateFailed = true;
					this.#failed = true;
					this.#set(EMPTY_ANSWERS);
				}
			});
		} catch {
			if (!this.#released) {
				this.#stateFailed = true;
				this.#failed = true;
				this.#set(EMPTY_ANSWERS);
			}
		}
	}

	#onState(state: RefState): void {
		if (state.kind === "failed" || state.kind === "ended") {
			this.#stateFailed = true;
			this.#failed = true;
			this.#set(EMPTY_ANSWERS);
		} else if (state.kind === "live") {
			this.#stateFailed = false;
			if (!this.#answersClosed && this.#answersWatch !== undefined && this.#failed) {
				this.#failed = false;
				this.#set(this.#answersWatch.value);
			}
		}
	}

	async #followAnswers(context: Context): Promise<void> {
		let watch: AnswersWatch;
		try {
			watch = await this.#ref.answers.watch(context);
		} catch {
			this.#closeAnswersWatch();
			return;
		}
		if (this.#released) {
			await watch.stop();
			return;
		}
		this.#answersWatch = watch;
		const stateKind = this.#stateWatch?.value.kind;
		if (this.#stateFailed || stateKind === "failed" || stateKind === "ended") {
			this.#failed = true;
			this.#set(EMPTY_ANSWERS);
		} else {
			this.#failed = false;
			this.#set(watch.value);
		}
		watch.start(async (call) => {
			if (this.#answersClosed || this.#released) return;
			if (call.kind === "value") {
				const curState = this.#stateWatch?.value.kind;
				if (this.#stateFailed || curState === "failed" || curState === "ended") {
					this.#failed = true;
					this.#set(EMPTY_ANSWERS);
				} else {
					this.#failed = false;
					this.#set(call.value);
				}
			} else {
				this.#closeAnswersWatch();
			}
		});
		void watch.closed.then(
			(end) => {
				if (end.kind !== "stopped" && end.kind !== "aborted") {
					this.#closeAnswersWatch();
				}
			},
			() => {
				this.#closeAnswersWatch();
			},
		);
	}

	#set(next: GivesAnswers): void {
		if (this.#released) return;
		this.answers = next;
		this.#settle();
		this.#changed();
	}
}

export function serveStudioThing(
	host: FacetHost<PiRoamPrincipal>,
	watchdogs: Set<ReturnType<typeof setTimeout>>,
	automationState: AutomationState = { disposed: false },
): void {
	const studioHomeByThing = new Map<StudioId, WorkspaceId>();

	thingServer(host, StudioKind, {
		implement: ({ thing, workspace, caller, granted, self }) => {
			const store = self.get(ArcadeStore, {});
			const runtime = self.registry(ServerRuntime);
			const studioRow = () => self.liveQuery(store.studios.one, { studio: thing }, { first: 1 });
			const healthRow = () => self.liveQuery(store.health.one, { studio: thing }, { first: 1 });
			const allRobotsLive = () => self.liveQuery(store.robots.all, {}, { first: 100 });
			const piInfo = self.get(Workspace, { workspace: PI_WORKSPACE }).info;
			const isScopedCaller = caller.kind !== "server";
			let callerAllowed: Watchable<RobotId[]> | undefined;
			const getCallerAllowedRobots = (): Watchable<RobotId[]> => {
				if (callerAllowed === undefined) {
					const targets = self.derive([allRobotsLive(), piInfo], ([robotsPage, pi]) => {
						if (caller.kind === "agent") {
							return robotsPage.rows
								.filter((r) => r.session !== "" && r.session === caller.session)
								.map((r) => ({ robot: r.robot, workspace: r.workspace }));
						}
						const isHome = studioHomeByThing.get(thing) === workspace || pi.workspace === workspace;
						const localRobots = robotsPage.rows.filter((r) => r.workspace === workspace);
						const candidates = !isHome && localRobots.length > 0 ? localRobots : robotsPage.rows;
						return candidates.map((r) => ({ robot: r.robot, workspace: r.workspace }));
					});
					callerAllowed = self.follow<RobotId[]>((observer, context) =>
						new PersonRobotAccess(runtime.value.host, targets, callerKeyOf(caller), observer).attach(context),
					);
				}
				return callerAllowed;
			};

			let ideaList: ReturnType<typeof makeIdeas> | undefined;
			let auditList: ReturnType<typeof makeAudits> | undefined;
			const makeIdeas = () => self.list("ideas", [[store.ideas.ofStudio, { studio: thing }]], { first: 50 });
			const makeAudits = () => self.list("audits", [[store.audits.ofStudio, { studio: thing }]], { first: 30 });
			const dailyQuotasList = () => self.list("dailyQuotas", [[store.dailyQuotas.ofStudio, { studio: thing }]]);
			const upgradesList = () => self.list("upgrades", [[store.upgrades.ofStudio, { studio: thing }]]);
			const surprisesList = () => self.list("surprises", [[store.surprises.ofStudio, { studio: thing }]]);
			const prefsList = () => self.list("preferences", [[store.preferences.ofStudio, { studio: thing }]]);

			/** Verifies Studio lives directly in `workspace` (row.from === null), not inherited into a child lab. */
			const isStudioHome = async (ctx: Ctx): Promise<boolean> => {
				if (caller.kind === "server") return true;
				return runtime.value.host.root(async (root) => {
					const list = await root.get(ThingsList, { workspace, kind: StudioKind.name, from: "" });
					const w = await list.list.watch(root);
					try {
						const entry = w.value.rows.find((r) => r.thing === thing);
						if (entry === undefined) return false;
						if (entry.from === null) {
							studioHomeByThing.set(thing, workspace);
							return true;
						}
						studioHomeByThing.set(thing, entry.from);
						return false;
					} finally {
						await w.stop();
					}
				}, ctx);
			};

			/** Global Studio settings/secrets/alerts require root-workspace `manage` (never inherited child-lab admin). */
			const isRootStudioAdmin = async (ctx: Ctx): Promise<boolean> => {
				if (caller.kind === "server") return true;
				return granted.has("manage") && (await isStudioHome(ctx));
			};

			const currentSettings = async (ctx: Ctx): Promise<PipelineSettings> => {
				const found = (await store.studios.one.page({ studio: thing }, 1, ctx)).items[0];
				return found?.settings ?? FALLBACK_STUDIO_SETTINGS;
			};

			const callerAccessOnRobot = async (
				robotWorkspace: WorkspaceId,
				robot: RobotId,
				session: string,
				ctx: Ctx,
			): Promise<{
				readonly robotTicks: readonly string[];
				readonly studioTicks: readonly string[];
			}> => {
				if (caller.kind === "server") {
					return {
						robotTicks: ["play", "participate", "build", "configure"],
						studioTicks: ["read", "participate", "configure", "manage"],
					};
				}
				if (caller.kind === "agent" && (session === "" || caller.session !== session)) {
					return { robotTicks: [], studioTicks: [] };
				}
				// Query Pi Roam `Gives` for BOTH person AND agent callers so revoked agent ACL ticks are enforced!
				const g = await ctx.get(Gives, { workspace: robotWorkspace, callerKey: callerKeyOf(caller) });
				const w = await g.answers.watch(ctx);
				try {
					const robotTicks = w.value[robot]?.ticks ?? [];
					const studioTicks = w.value[thing]?.ticks ?? [];
					return { robotTicks, studioTicks };
				} finally {
					await w.stop();
				}
			};

			const requireRobotTick = async (
				robot: RobotId,
				tick: "play" | "participate" | "build" | "configure",
				ctx: Ctx,
			) => {
				const rRow = (await store.robots.one.page({ robot }, 1, ctx)).items[0];
				if (rRow === undefined) throw invalid("args", `arcade.gamelab: no robot ${robot}`);
				const { robotTicks } = await callerAccessOnRobot(rRow.workspace, robot, rRow.session, ctx);
				const ok =
					tick === "participate"
						? robotTicks.includes("participate") || robotTicks.includes("configure")
						: robotTicks.includes(tick);
				if (!ok) {
					throw forbidden(`arcade.gamelab: requires ${tick} permission on robot ${robot}`);
				}
				return { canConfigure: robotTicks.includes("configure") };
			};

			const configurableRobots = async (ctx: Ctx): Promise<Set<RobotId>> => {
				const allRobots = (await store.robots.all.page({}, 100, ctx)).items;
				const allowed = new Set<RobotId>();
				for (const r of allRobots) {
					const { robotTicks } = await callerAccessOnRobot(r.workspace, r.robot, r.session, ctx);
					if (robotTicks.includes("configure")) allowed.add(r.robot);
				}
				return allowed;
			};

			const scopeList = <T extends { robot: RobotId } & JsonValue>(
				src: Watchable<{ rows: T[]; moreAfter: boolean }>,
			): Watchable<{ rows: T[]; moreAfter: boolean }> => {
				if (isScopedCaller) {
					return self.derive([src, getCallerAllowedRobots()], ([p, allowed]) => {
						if (allowed.length === 0) return { ...p, rows: [] };
						const set = new Set(allowed);
						return { ...p, rows: p.rows.filter((row) => set.has(row.robot)) };
					});
				}
				return src;
			};

			/** Returns privacy-blocklist names strictly from labs visible to this caller (no cross-lab name leakage). */
			const visiblePrivacyNames = async (ctx: Ctx): Promise<string[]> => {
				if (caller.kind === "server") return store.allChildNames({}, ctx);
				const allRobots = (await store.robots.all.page({}, 200, ctx)).items;
				const visible = [];
				for (const r of allRobots) {
					const { robotTicks } = await callerAccessOnRobot(r.workspace, r.robot, r.session, ctx);
					if (robotTicks.includes("play")) visible.push(r);
				}
				return collectPrivacyNames(visible);
			};

			return {
				settings: () =>
					caller.kind === "server"
						? self.derive([studioRow()], ([{ rows }]) => rows[0]?.settings ?? FALLBACK_STUDIO_SETTINGS)
						: self.derive([studioRow(), piInfo], ([{ rows }, pi]) => {
								const raw = rows[0]?.settings ?? FALLBACK_STUDIO_SETTINGS;
								const isHome = studioHomeByThing.get(thing) === workspace || pi.workspace === workspace;
								return granted.has("manage") && isHome ? raw : redactStudioSettings(raw);
							}),
				health: () => {
					const hSrc = healthRow();
					if (isScopedCaller) {
						return self.derive([hSrc, getCallerAllowedRobots()], ([{ rows }, allowed]) => {
							const h = rows[0]?.health ?? HEALTHY_STUDIO;
							if (h.robot === null) return h;
							return allowed.includes(h.robot) ? h : HEALTHY_STUDIO;
						});
					}
					return self.derive([hSrc], ([{ rows }]) => rows[0]?.health ?? HEALTHY_STUDIO);
				},
				dailyQuotas: () => scopeList(dailyQuotasList().value),
				ideas: () => {
					ideaList = makeIdeas();
					return scopeList(ideaList.value);
				},
				upgrades: () => scopeList(upgradesList().value),
				surprises: () => scopeList(surprisesList().value),
				preferences: () => scopeList(prefsList().value),
				audits: () => {
					auditList = makeAudits();
					return scopeList(auditList.value);
				},
				moreIdeas: (ctx) => ideaList?.more(ctx) ?? Promise.resolve(null),
				moreAudits: (ctx) => auditList?.more(ctx) ?? Promise.resolve(null),
				snapshot: async (_args, ctx) => {
					// Uses projected store queries (`gameMeta`) so snapshot NEVER reads 2x512KB game `html`/`previous` blobs.
					const [studioPage, healthPage, allRobots, qPage, iPage, uPage, sPage, pPage, aPage] = await Promise.all([
						store.studios.one.page({ studio: thing }, 1, ctx),
						store.health.one.page({ studio: thing }, 1, ctx),
						store.robots.all.page({}, 100, ctx),
						store.dailyQuotas.ofStudio.page({ studio: thing }, 200, ctx),
						store.ideas.ofStudio.page({ studio: thing }, 200, ctx),
						store.upgrades.ofStudio.page({ studio: thing }, 200, ctx),
						store.surprises.ofStudio.page({ studio: thing }, 100, ctx),
						store.preferences.ofStudio.page({ studio: thing }, 200, ctx),
						store.audits.ofStudio.page({ studio: thing }, 100, ctx),
					]);
					const rawSettings = studioPage.items[0]?.settings ?? FALLBACK_STUDIO_SETTINGS;
					const rawHealth = healthPage.items[0]?.health ?? HEALTHY_STUDIO;
					const visibleLabs = [];
					for (const r of allRobots.items) {
						const { robotTicks } = await callerAccessOnRobot(r.workspace, r.robot, r.session, ctx);
						if (!robotTicks.includes("play")) continue;
						const rGames = (await store.gameMeta.ofRobot.page({ robot: r.robot }, 200, ctx)).items;
						visibleLabs.push({
							robot: r.robot,
							workspace: r.workspace,
							session: r.session,
							child: r.settings.child,
							age: r.settings.age,
							language: r.settings.language,
							robotName: r.settings.robot,
							theme: r.settings.theme,
							gamesCount: rGames.length,
							armedCount: rGames.filter((g) => g.autoImprove).length,
						});
					}
					const allowedRobots = new Set(visibleLabs.map((l) => l.robot));
					const visibleHealth =
						rawHealth.robot === null || allowedRobots.has(rawHealth.robot) ? rawHealth : HEALTHY_STUDIO;
					const canSeeSensitive = await isRootStudioAdmin(ctx);
					return {
						settings: canSeeSensitive ? rawSettings : redactStudioSettings(rawSettings),
						health: visibleHealth,
						labs: visibleLabs,
						dailyQuotas: qPage.items.filter((r) => allowedRobots.has(r.robot)),
						ideas: iPage.items.filter((r) => allowedRobots.has(r.robot)),
						upgrades: uPage.items.filter((r) => allowedRobots.has(r.robot)),
						surprises: sPage.items.filter((r) => allowedRobots.has(r.robot)),
						preferences: pPage.items.filter((r) => allowedRobots.has(r.robot)),
						audits: aPage.items.filter((r) => allowedRobots.has(r.robot)),
					};
				},
				checkDailyQuota: async ({ robot }, ctx) => {
					await requireRobotTick(robot, "play", ctx);
					return store.checkDailyQuota({ studio: thing, robot }, ctx);
				},
				auditHtml: async ({ html }, ctx) => {
					const redactTerms = !(await isRootStudioAdmin(ctx));
					return analyzeGameHtml(html, await currentSettings(ctx), await visiblePrivacyNames(ctx), {
						redactTerms,
					});
				},
				prepareExport: async ({ slug, html, language }, ctx) => {
					const redactTerms = !(await isRootStudioAdmin(ctx));
					return prepareExportHtml(
						html,
						slug,
						await currentSettings(ctx),
						await visiblePrivacyNames(ctx),
						language,
						{
							redactTerms,
						},
					);
				},

				reportProviderError: async ({ robot, detail }, ctx) => {
					if (robot !== undefined) {
						await requireRobotTick(robot, "participate", ctx);
					} else if (!(await isRootStudioAdmin(ctx))) {
						throw forbidden(
							"arcade.gamelab: requires root Studio manage permission to report studio-wide errors",
						);
					}
					return store.reportProviderError({ studio: thing, robot: robot ?? null, detail }, ctx);
				},
				triggerSurprise: async ({ robot, twist }, ctx) => {
					await requireRobotTick(robot, "participate", ctx);
					return store.triggerSurprise({ studio: thing, robot, twist: twist ?? "" }, ctx);
				},
				setSurpriseStatus: async ({ robot, surprise, status }, ctx) => {
					await requireRobotTick(robot, "participate", ctx);
					return store.setSurpriseStatus({ studio: thing, robot, surprise, status }, ctx);
				},
				setAutoImprove: async ({ robot, game, enabled, tags }, ctx) => {
					const { canConfigure } = await requireRobotTick(robot, "participate", ctx);
					const page = await store.page({ robot, game }, ctx);
					if (page === null || (page.hidden && !canConfigure)) {
						throw invalid("args", `arcade.gamelab: no game ${game}`);
					}
					return store.setAutoImprove({ robot, game, enabled, tags: tags ?? [] }, ctx);
				},
				proposeUpgrade: async ({ robot, game, gameTitle, featureTitle, featureSummary, featureTags }, ctx) => {
					const { canConfigure } = await requireRobotTick(robot, "build", ctx);
					const page = await store.page({ robot, game }, ctx);
					if (page === null || (page.hidden && !canConfigure)) {
						throw invalid("args", `arcade.gamelab: cannot propose upgrade for missing game ${game}`);
					}
					const settings = await currentSettings(ctx);
					const rejected = validateGameHtmlOnServer(page.html, settings.maxHtmlKb, {
						strictSandboxGuard: settings.strictSandboxGuard,
						enforcePerformanceBudget: settings.enforcePerformanceBudget,
					});
					if (rejected !== null) throw invalid("args", `Cannot propose broken upgrade — ${rejected}`);
					const errs = await store.errors({ robot, game }, ctx);
					if (errs.length > 0) {
						throw invalid(
							"args",
							`Cannot propose upgrade while game has runtime errors: ${errs[0]!.slice(0, 180)} — fix errors first.`,
						);
					}
					return store.proposeUpgrade(
						{ studio: thing, robot, game, gameTitle, featureTitle, featureSummary, featureTags },
						ctx,
					);
				},
				decideUpgrade: async ({ robot, upgrade, keep }, ctx) => {
					const { canConfigure } = await requireRobotTick(robot, "participate", ctx);
					if (!canConfigure) {
						const uRow = (await store.upgrades.ofStudio.page({ studio: thing }, 250, ctx)).items.find(
							(u) => u.robot === robot && u.upgrade === upgrade,
						);
						if (uRow === undefined) {
							throw invalid("args", `arcade.gamelab: no upgrade ${upgrade}`);
						}
						const page = await store.page({ robot, game: uRow.game }, ctx);
						if (page === null || page.hidden) {
							throw invalid("args", `arcade.gamelab: no upgrade ${upgrade}`);
						}
					}
					return store.decideUpgrade({ studio: thing, robot, upgrade, keep }, ctx);
				},
				recordPreference: async ({ robot, tag, delta }, ctx) => {
					await requireRobotTick(robot, "participate", ctx);
					return store.recordPreference({ studio: thing, robot, tag, delta }, ctx);
				},
				addIdea: async ({ robot, title, emoji, tags, notes }, ctx) => {
					await requireRobotTick(robot, "participate", ctx);
					return store.addIdea(
						{ studio: thing, robot, title, emoji: emoji ?? "🎮", tags: tags ?? [], notes: notes ?? "" },
						ctx,
					);
				},
				updateIdea: async ({ robot, idea, status, notes, tags }, ctx) => {
					await requireRobotTick(robot, "participate", ctx);
					return store.updateIdea(
						{ studio: thing, robot, idea, status: status ?? null, notes: notes ?? null, tags: tags ?? null },
						ctx,
					);
				},
				starIdea: async ({ robot, idea }, ctx) => {
					await requireRobotTick(robot, "participate", ctx);
					return store.starIdea({ studio: thing, robot, idea }, ctx);
				},
				recordAudit: async ({ robot, gameTitle, html }, ctx) => {
					await requireRobotTick(robot, "participate", ctx);
					return store.recordAudit(
						{ studio: thing, robot, gameTitle, html, extraBlocklist: await visiblePrivacyNames(ctx) },
						ctx,
					);
				},
				forgeSprite: async (req, ctx) => {
					if (req.size !== undefined && req.size !== 16 && req.size !== 24) {
						throw invalid("args", "arcade.gamelab: forgeSprite size must be 16 or 24");
					}
					const settings = await currentSettings(ctx);
					const extRoot = externalAssetRootFromApi(settings.sidecars.assetApiUrl);
					return forgePixelAsset(req, {
						baseUrl: FORGE_PATH,
						cache: {
							get: async (hash) => {
								const b64 = await store.getForgedPng({ hash }, ctx);
								return b64 === null ? null : Buffer.from(b64, "base64");
							},
							put: async (hash, png) => {
								await store.putForgedPng({ hash, pngB64: png.toString("base64") }, ctx);
							},
						},
						readSourcePng: async (sourcePath) => {
							const cleaned = sourcePath.replace(/^\/+/, "");
							const forgePrefix = `${FORGE_PATH.replace(/^\/+/, "")}/`;
							const isForgePath = cleaned.toLowerCase().startsWith(forgePrefix.toLowerCase());
							const forgeCandidate = isForgePath
								? cleaned.slice(forgePrefix.length)
								: cleaned.replace(/^(?:assets\/)?gen\//i, "");
							const m = FORGED_PNG_NAME_RE.exec(forgeCandidate);
							if (m?.[1]) {
								const b64 = await store.getForgedPng({ hash: m[1].toLowerCase() }, ctx);
								if (b64 !== null) return Buffer.from(b64, "base64");
								if (isForgePath) return null;
							}
							if (!extRoot) return null;
							const rel = safeLocalAssetRel(cleaned.replace(/^assets\//i, ""));
							if (rel === null) return null;
							const res = await safeOutboundRequest(`${extRoot}/${encodeURI(rel)}`, {
								timeoutMs: 5000,
								maxBytes: 4 * 1024 * 1024,
							});
							return res?.ok ? res.body : null;
						},
					});
				},

				grantBonusGames: async ({ robot, delta }, ctx) => {
					await requireRobotTick(robot, "configure", ctx);
					return store.grantBonusGames({ studio: thing, robot, delta }, ctx);
				},
				clearHealthAlert: async (_args, ctx) => {
					const cur = (await store.health.one.page({ studio: thing }, 1, ctx)).items[0]?.health;
					const rootAdmin = await isRootStudioAdmin(ctx);
					if (cur && cur.robot !== null) {
						if (!rootAdmin) await requireRobotTick(cur.robot, "configure", ctx);
					} else if (!rootAdmin) {
						throw forbidden(
							"arcade.gamelab: requires root Studio manage permission to clear studio-wide health alerts",
						);
					}
					return store.clearHealthAlert({ studio: thing }, ctx);
				},
				runOvernightNow: async (_args, ctx) =>
					dispatchOvernightUpgrades(
						runtime,
						thing,
						watchdogs,
						ctx,
						await configurableRobots(ctx),
						automationState,
					),
				applyModelRouting: async (_args, ctx) =>
					applyModelRoutingToLabs(runtime, thing, ctx, await configurableRobots(ctx)),
				resetRobotContext: async ({ robot }, ctx) => {
					if (robot !== undefined) {
						await requireRobotTick(robot, "configure", ctx);
						return resetLabContexts(runtime, thing, robot, ctx);
					}
					return resetLabContexts(runtime, thing, undefined, ctx, await configurableRobots(ctx));
				},

				updateSettings: async (patch, ctx) => {
					if (!(await isRootStudioAdmin(ctx))) {
						throw forbidden("arcade.gamelab: global studio settings may only be changed by a root Studio admin");
					}
					return store.patchStudioSettings({ studio: thing, patch }, ctx);
				},
				removeIdea: async ({ robot, idea }, ctx) => {
					await requireRobotTick(robot, "configure", ctx);
					return store.removeIdea({ studio: thing, robot, idea }, ctx);
				},
			};
		},
		making: async ({ thing, workspace }, ctx) => {
			studioHomeByThing.set(thing, workspace);
			await (await ctx.get(ArcadeStore, {})).putStudio({ studio: thing }, ctx);
		},
		deleted: async (thing, ctx) => {
			studioHomeByThing.delete(thing);
			await (await ctx.get(ArcadeStore, {})).clearStudio({ studio: thing }, ctx);
		},
	});
}
