// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Marsmensch <928334+Marsmensch@users.noreply.github.com>
// `StudioKind` thing server for Arcade GameLab with strict per-lab isolation on BOTH RPC methods AND live list streams.

import {
	type Ctx,
	callerKeyOf,
	type FacetHost,
	forbidden,
	invalid,
	type JsonValue,
	type PiRoamPrincipal,
	type Watchable,
	type WorkspaceId,
} from "@earendil-works/pi-roam/v1";
import { Gives, ServerRuntime, thingServer } from "@earendil-works/pi-roam/v1/server";
import {
	analyzeGameHtml,
	isSafeAssetBaseUrl,
	prepareExportHtml,
	safeLocalAssetRel,
	validateOutboundServiceUrl,
} from "../audit.ts";
import { FORGE_PATH, HEALTHY_STUDIO, type PipelineSettings, type RobotId, StudioKind } from "../contract.ts";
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
import { defined, FORGED_PNG_NAME_RE, safeOutboundRequest } from "./http-utils.ts";

function redactStudioSettings(settings: PipelineSettings): PipelineSettings {
	return {
		...settings,
		privacyBlocklist: [],
		sidecars: { assetApiUrl: "", assetBaseUrl: "" },
	};
}

export function serveStudioThing(
	host: FacetHost<PiRoamPrincipal>,
	watchdogs: Set<ReturnType<typeof setTimeout>>,
	automationState: AutomationState = { disposed: false },
): void {
	thingServer(host, StudioKind, {
		implement: ({ thing, workspace, caller, granted, self }) => {
			const store = self.get(ArcadeStore, {});
			const runtime = self.registry(ServerRuntime);
			// Only Studio Admins (`manage`) see all labs directly at root; non-admin editors see authorized labs via `snapshot()` or lab-scoped streams.
			const canSeeAllLabs = granted.has("manage");
			const canSeeSensitiveSettings = caller.kind === "server" || granted.has("configure");
			const studioRow = () => self.liveQuery(store.studios.one, { studio: thing }, { first: 1 });
			const healthRow = () => self.liveQuery(store.health.one, { studio: thing }, { first: 1 });
			const allRobotsLive = () => self.liveQuery(store.robots.all, {}, { first: 100 });
			const wsRobotsLive = () => self.liveQuery(store.robots.inWorkspace, { workspace }, { first: 50 });
			const wsGives =
				caller.kind !== "server" && caller.kind !== "agent"
					? self.get(Gives, { workspace, callerKey: callerKeyOf(caller) })
					: null;

			let ideaList: ReturnType<typeof makeIdeas> | undefined;
			let auditList: ReturnType<typeof makeAudits> | undefined;
			const makeIdeas = () => self.list("ideas", [[store.ideas.ofStudio, { studio: thing }]], { first: 50 });
			const makeAudits = () => self.list("audits", [[store.audits.ofStudio, { studio: thing }]], { first: 30 });
			const dailyQuotasList = () => self.list("dailyQuotas", [[store.dailyQuotas.ofStudio, { studio: thing }]]);
			const upgradesList = () => self.list("upgrades", [[store.upgrades.ofStudio, { studio: thing }]]);
			const surprisesList = () => self.list("surprises", [[store.surprises.ofStudio, { studio: thing }]]);
			const prefsList = () => self.list("preferences", [[store.preferences.ofStudio, { studio: thing }]]);

			const filterAgentRows = <T extends { robot: RobotId }>(
				rows: readonly T[],
				robotsPage: { readonly rows: readonly { readonly robot: RobotId; readonly session: string }[] },
			): T[] => {
				if (caller.kind !== "agent") return [...rows];
				const allowed = new Set(
					robotsPage.rows.filter((r) => r.session !== "" && r.session === caller.session).map((r) => r.robot),
				);
				return rows.filter((row) => allowed.has(row.robot));
			};

			const filterPersonRows = <T extends { robot: RobotId }>(
				rows: readonly T[],
				wsRows: { readonly rows: readonly { readonly robot: RobotId }[] },
				answers: Readonly<Record<string, { readonly ticks: readonly string[] } | undefined>>,
			): T[] => {
				if (canSeeAllLabs) return [...rows];
				if (wsRows.rows.length === 0) return [];
				const allowed = new Set(
					wsRows.rows.filter((r) => answers[r.robot]?.ticks.includes("play")).map((r) => r.robot),
				);
				return rows.filter((row) => allowed.has(row.robot));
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
				if (caller.kind === "agent") {
					if (session !== "" && caller.session === session) {
						return { robotTicks: ["play", "participate", "build"], studioTicks: ["read", "participate"] };
					}
					return { robotTicks: [], studioTicks: [] };
				}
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
				if (caller.kind === "agent") {
					return self.derive([src, allRobotsLive()], ([p, r]) => ({
						...p,
						rows: filterAgentRows(p.rows, r),
					}));
				}
				if (wsGives !== null) {
					return self.derive([src, wsRobotsLive(), wsGives.answers], ([p, w, a]) => ({
						...p,
						rows: filterPersonRows(p.rows, w, a),
					}));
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
					self.derive([studioRow()], ([{ rows }]) => {
						const raw = rows[0]?.settings ?? FALLBACK_STUDIO_SETTINGS;
						return canSeeSensitiveSettings ? raw : redactStudioSettings(raw);
					}),
				health: () => {
					const hSrc = healthRow();
					if (caller.kind === "agent") {
						return self.derive([hSrc, allRobotsLive()], ([{ rows }, r]) => {
							const h = rows[0]?.health ?? HEALTHY_STUDIO;
							if (h.robot === null) return h;
							const allowed = r.rows.some(
								(row) => row.robot === h.robot && row.session !== "" && row.session === caller.session,
							);
							return allowed ? h : HEALTHY_STUDIO;
						});
					}
					if (wsGives !== null) {
						return self.derive([hSrc, wsRobotsLive(), wsGives.answers], ([{ rows }, w, a]) => {
							const h = rows[0]?.health ?? HEALTHY_STUDIO;
							if (h.robot === null) return h;
							if (w.rows.length === 0) return canSeeAllLabs ? h : HEALTHY_STUDIO;
							return a[h.robot]?.ticks.includes("play") ? h : HEALTHY_STUDIO;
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
					return {
						settings: canSeeSensitiveSettings ? rawSettings : redactStudioSettings(rawSettings),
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
				auditHtml: async ({ html }, ctx) =>
					analyzeGameHtml(html, await currentSettings(ctx), await visiblePrivacyNames(ctx)),
				prepareExport: async ({ slug, html, language }, ctx) =>
					prepareExportHtml(html, slug, await currentSettings(ctx), await visiblePrivacyNames(ctx), language),

				reportProviderError: async ({ robot, detail }, ctx) => {
					if (robot !== undefined) {
						await requireRobotTick(robot, "participate", ctx);
					} else if (caller.kind !== "server" && !granted.has("configure")) {
						throw forbidden("arcade.gamelab: requires configure permission to report studio-wide errors");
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
					await requireRobotTick(robot, "participate", ctx);
					return store.setAutoImprove({ robot, game, enabled, tags: tags ?? [] }, ctx);
				},
				proposeUpgrade: async ({ robot, game, gameTitle, featureTitle, featureSummary, featureTags }, ctx) => {
					const { canConfigure } = await requireRobotTick(robot, "build", ctx);
					const page = await store.page({ robot, game }, ctx);
					if (page === null || (page.hidden && !canConfigure)) {
						throw invalid("args", `arcade.gamelab: cannot propose upgrade for missing game ${game}`);
					}
					const settings = await currentSettings(ctx);
					const rejected = validateGameHtmlOnServer(page.html, settings.maxHtmlKb);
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
					await requireRobotTick(robot, "participate", ctx);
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
							const m = FORGED_PNG_NAME_RE.exec(sourcePath.replace(/^gen\//, ""));
							if (m?.[1]) {
								const b64 = await store.getForgedPng({ hash: m[1].toLowerCase() }, ctx);
								return b64 === null ? null : Buffer.from(b64, "base64");
							}
							if (!extRoot) return null;
							const rel = safeLocalAssetRel(sourcePath);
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
					if (cur && cur.robot !== null && !granted.has("manage")) {
						await requireRobotTick(cur.robot, "configure", ctx);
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
					const cur = await currentSettings(ctx);
					const nextSidecars = patch.sidecars ?? cur.sidecars;
					const safeApi = validateOutboundServiceUrl(nextSidecars.assetApiUrl);
					if (safeApi === null) {
						throw invalid("args", "arcade.gamelab: invalid sidecars.assetApiUrl");
					}
					if (!isSafeAssetBaseUrl(nextSidecars.assetBaseUrl)) {
						throw invalid("args", "arcade.gamelab: invalid sidecars.assetBaseUrl");
					}
					const next: PipelineSettings = {
						...cur,
						...defined(patch),
						schedule: patch.schedule ?? cur.schedule,
						modelRouting: patch.modelRouting ?? cur.modelRouting,
						sidecars: {
							assetApiUrl: safeApi,
							assetBaseUrl: nextSidecars.assetBaseUrl.trim().replace(/\/+$/, ""),
						},
					};
					return store.updateStudioSettings({ studio: thing, settings: next }, ctx);
				},
				removeIdea: async ({ robot, idea }, ctx) => {
					await requireRobotTick(robot, "configure", ctx);
					return store.removeIdea({ studio: thing, robot, idea }, ctx);
				},
			};
		},
		making: async ({ thing }, ctx) => {
			await (await ctx.get(ArcadeStore, {})).putStudio({ studio: thing }, ctx);
		},
		deleted: async (thing, ctx) => {
			await (await ctx.get(ArcadeStore, {})).clearStudio({ studio: thing }, ctx);
		},
	});
}
