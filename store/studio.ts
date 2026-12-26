// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Marsmensch <928334+Marsmensch@users.noreply.github.com>
// Studio, quota, surprise, overnight upgrade, preference learning, audit & Pixel Forge cache mutations for `ArcadeStore`.

import {
	and,
	type Ctx,
	type EpochMs,
	epochNow,
	eq,
	invalid,
	query,
	type WorkspaceId,
} from "@earendil-works/pi-roam/v1";
import { analyzeGameHtml, buildSurpriseBrief, classifyModelError, sanitizePromptText, studioClock } from "../audit.ts";
import {
	type AuditId,
	type AuditRow,
	ageBandOf,
	defaultStudioSettings,
	type GameId,
	HEALTHY_STUDIO,
	type IdeaId,
	type IdeaRow,
	type IdeaStatus,
	type LabSummary,
	type OvernightOutcome,
	type PipelineSettings,
	type ProviderHealth,
	type RobotId,
	type StudioId,
	type SurpriseId,
	type SurpriseRow,
	type SurpriseStatus,
	type UpgradeId,
	type UpgradeRow,
	type UpgradeStatus,
} from "../contract.ts";
import {
	collectPrivacyNames,
	refused,
	type StoreHelpers,
	type StoreSelf,
	type StoreTables,
	sha256Hex,
	toAuditRow,
	toGameRow,
	toIdeaRow,
	toPreferenceRow,
	toQuotaRow,
	toSurpriseRow,
	toUpgradeRow,
} from "./mappers.ts";
import {
	Audits,
	DailyQuotas,
	ForgedAssets,
	Games,
	Ideas,
	MAX_FORGED_CACHE,
	Preferences,
	Robots,
	Surprises,
	UpgradeSnapshots,
	Upgrades,
} from "./schema.ts";

const MAX_AUDITS_PER_STUDIO = 200;
const MAX_SURPRISES_PER_STUDIO = 100;
const MAX_UPGRADES_PER_STUDIO = 200;
const OVERNIGHT_SNAPSHOT_SLOT = "overnight";

export function buildStudioMethods(self: StoreSelf, tables: StoreTables, helpers: StoreHelpers) {
	const {
		robots,
		games,
		studios,
		health,
		dailyQuotas,
		ideas,
		upgrades,
		surprises,
		preferences,
		audits,
		forgedAssets,
		upgradeSnapshots,
	} = tables;
	const { nextAt, mustGame, studioSettingsOf, computeQuota, bumpPreference } = helpers;
	let lastForgeEvictAt = 0;

	return {
		putStudio: ({ studio }: { studio: StudioId }, ctx: Ctx) =>
			self.tx(async (tx) => {
				if ((await tx.get(studios, { studio })) === undefined) {
					tx.put(studios, { studio, settings: defaultStudioSettings(), updatedAt: epochNow() });
					tx.put(health, { studio, health: HEALTHY_STUDIO });
				}
				return null;
			}, ctx),

		clearStudio: ({ studio }: { studio: StudioId }, ctx: Ctx) =>
			self.tx(async (tx) => {
				tx.delete(studios, { studio });
				tx.delete(health, { studio });
				tx.deleteWhere(dailyQuotas, (r) => eq(r.studio, studio));
				tx.deleteWhere(ideas, (r) => eq(r.studio, studio));
				tx.deleteWhere(upgrades, (r) => eq(r.studio, studio));
				tx.deleteWhere(surprises, (r) => eq(r.studio, studio));
				tx.deleteWhere(preferences, (r) => eq(r.studio, studio));
				tx.deleteWhere(audits, (r) => eq(r.studio, studio));
				return null;
			}, ctx),

		updateStudioSettings: ({ studio, settings }: { studio: StudioId; settings: PipelineSettings }, ctx: Ctx) =>
			self.tx(async (tx) => {
				tx.put(studios, { studio, settings, updatedAt: epochNow() });
				return settings;
			}, ctx),

		allChildNames: (_args: Record<string, never>, ctx: Ctx) =>
			self.tx(async (tx) => {
				const all = (await tx.page(robots, query(Robots), 200)).items;
				return collectPrivacyNames(all);
			}, ctx),

		snapshot: ({ studio }: { studio: StudioId }, ctx: Ctx) =>
			self.tx(async (tx) => {
				const settings = await studioSettingsOf(tx, studio);
				const hRow = await tx.get(health, { studio });
				const allRobots = (await tx.page(robots, query(Robots), 100)).items;
				const labs: LabSummary[] = [];
				for (const r of allRobots) {
					const rGames = (
						await tx.page(
							games,
							query(Games).where((g) => eq(g.robot, r.robot)),
							200,
						)
					).items;
					labs.push({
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
				const qRows = (
					await tx.page(
						dailyQuotas,
						query(DailyQuotas)
							.where((r) => eq(r.studio, studio))
							.orderBy((r) => r.updatedAt, "desc"),
						200,
					)
				).items;
				const iRows = (
					await tx.page(
						ideas,
						query(Ideas)
							.where((r) => eq(r.studio, studio))
							.orderBy((r) => r.updatedAt, "desc"),
						200,
					)
				).items;
				const uRows = (
					await tx.page(
						upgrades,
						query(Upgrades)
							.where((r) => eq(r.studio, studio))
							.orderBy((r) => r.createdAt, "desc"),
						200,
					)
				).items;
				const sRows = (
					await tx.page(
						surprises,
						query(Surprises)
							.where((r) => eq(r.studio, studio))
							.orderBy((r) => r.createdAt, "desc"),
						100,
					)
				).items;
				const pRows = (
					await tx.page(
						preferences,
						query(Preferences)
							.where((r) => eq(r.studio, studio))
							.orderBy((r) => r.updatedAt, "desc"),
						200,
					)
				).items;
				const aRows = (
					await tx.page(
						audits,
						query(Audits)
							.where((r) => eq(r.studio, studio))
							.orderBy((r) => r.auditedAt, "desc"),
						100,
					)
				).items;
				return {
					settings,
					health: hRow?.health ?? HEALTHY_STUDIO,
					labs,
					dailyQuotas: qRows.map(toQuotaRow),
					ideas: iRows.map(toIdeaRow),
					upgrades: uRows.map(toUpgradeRow),
					surprises: sRows.map(toSurpriseRow),
					preferences: pRows.map(toPreferenceRow),
					audits: aRows.map(toAuditRow),
				};
			}, ctx),

		checkDailyQuota: ({ studio, robot }: { studio: StudioId; robot: RobotId }, ctx: Ctx) =>
			self.tx((tx) => computeQuota(tx, studio, robot), ctx),

		grantBonusGames: ({ studio, robot, delta }: { studio: StudioId; robot: RobotId; delta: number }, ctx: Ctx) =>
			self.tx(async (tx) => {
				const settings = await studioSettingsOf(tx, studio);
				const { dateKey } = studioClock(settings.schedule.timezone);
				const prev = await tx.get(dailyQuotas, { studio, robot, dateKey });
				tx.put(dailyQuotas, {
					studio,
					robot,
					dateKey,
					used: prev?.used ?? 0,
					bonus: (prev?.bonus ?? 0) + delta,
					gameKeys: prev?.gameKeys ?? { items: [] },
					updatedAt: epochNow(),
				});
				return computeQuota(tx, studio, robot);
			}, ctx),

		reportProviderError: (
			{ studio, robot, detail }: { studio: StudioId; robot: RobotId | null; detail: string },
			ctx: Ctx,
		) =>
			self.tx(async (tx) => {
				const c = classifyModelError(detail);
				const next: ProviderHealth = {
					code: c.code,
					robot,
					detail: detail.slice(0, 750),
					parentMessage: c.parent.en,
					kidMessage: c.kid.en,
					occurredAt: epochNow(),
				};
				tx.put(health, { studio, health: next });
				return next;
			}, ctx),

		clearHealthAlert: ({ studio }: { studio: StudioId }, ctx: Ctx) =>
			self.tx(async (tx) => {
				const next: ProviderHealth = { ...HEALTHY_STUDIO, occurredAt: epochNow() };
				tx.put(health, { studio, health: next });
				return next;
			}, ctx),

		triggerSurprise: ({ studio, robot, twist }: { studio: StudioId; robot: RobotId; twist: string }, ctx: Ctx) =>
			self.tx(async (tx) => {
				const q = await computeQuota(tx, studio, robot);
				if (!q.allowed) {
					throw invalid("args", `Daily new-game limit reached (${q.used}/${q.effectiveLimit} today).`);
				}
				if (q.limit > 0) {
					const activeCutoff = Date.now() - 10 * 60_000;
					const recentSurprises = (
						await tx.page(
							surprises,
							query(Surprises)
								.where((r) => and(eq(r.studio, studio), eq(r.robot, robot)))
								.orderBy((r) => r.createdAt, "desc"),
							20,
						)
					).items;
					const inFlight = recentSurprises.filter(
						(s) => (s.status === "pending" || s.status === "building") && s.createdAt >= activeCutoff,
					).length;
					if (inFlight >= q.remaining) {
						throw invalid(
							"args",
							`Daily new-game limit reached (${q.used} created + ${inFlight} in progress / ${q.effectiveLimit} today).`,
						);
					}
				}
				const rRow = await tx.get(robots, { robot });
				const pRows = (
					await tx.page(
						preferences,
						query(Preferences).where((r) => and(eq(r.studio, studio), eq(r.robot, robot))),
						200,
					)
				).items.map(toPreferenceRow);
				const gRows = (
					await tx.page(
						games,
						query(Games).where((r) => eq(r.robot, robot)),
						50,
					)
				).items;
				const brief = buildSurpriseBrief({
					ageBand: ageBandOf(rRow?.settings.age ?? 10),
					language: rRow?.settings.language ?? "en",
					preferences: pRows,
					existingTitles: gRows.map((g) => g.title),
					twist,
				});
				const row: SurpriseRow = {
					surprise: crypto.randomUUID().slice(0, 12) as SurpriseId,
					robot,
					twist,
					brief,
					status: "pending",
					createdAt: epochNow(),
				};
				tx.put(surprises, { studio, ...row });
				// Bounded retention: prune oldest terminal surprises beyond MAX_SURPRISES_PER_STUDIO
				const allSurprises = (
					await tx.page(
						surprises,
						query(Surprises)
							.where((r) => eq(r.studio, studio))
							.orderBy((r) => r.createdAt, "desc"),
						MAX_SURPRISES_PER_STUDIO + 40,
					)
				).items;
				if (allSurprises.length > MAX_SURPRISES_PER_STUDIO) {
					for (const old of allSurprises.slice(MAX_SURPRISES_PER_STUDIO)) {
						if (old.status === "done" || old.status === "dismissed") {
							tx.delete(surprises, { studio, robot: old.robot, surprise: old.surprise });
						}
					}
				}
				return row;
			}, ctx),

		setSurpriseStatus: (
			{
				studio,
				robot,
				surprise,
				status,
			}: { studio: StudioId; robot: RobotId; surprise: SurpriseId; status: SurpriseStatus },
			ctx: Ctx,
		) =>
			self.tx(async (tx) => {
				const row = await tx.get(surprises, { studio, robot, surprise });
				if (row === undefined) throw refused(`no surprise ${surprise}`);
				if (row.status === status) return toSurpriseRow(row);
				const allowed: Record<SurpriseStatus, readonly SurpriseStatus[]> = {
					pending: ["building", "done", "dismissed"],
					building: ["done", "dismissed"],
					done: [],
					dismissed: [],
				};
				if (!allowed[row.status].includes(status)) {
					throw refused(`invalid surprise status transition (${row.status} -> ${status})`);
				}
				tx.update(surprises, { studio, robot, surprise }, { status });
				return toSurpriseRow({ ...row, status });
			}, ctx),

		setAutoImprove: (
			{ robot, game, enabled, tags }: { robot: RobotId; game: GameId; enabled: boolean; tags: readonly string[] },
			ctx: Ctx,
		) =>
			self.tx(async (tx) => {
				const row = await mustGame(tx, robot, game);
				const nextTags = tags.length > 0 ? [...tags] : row.tags.items;
				tx.update(games, { robot, game }, { autoImprove: enabled, tags: { items: nextTags } });
				return toGameRow({ ...row, autoImprove: enabled, tags: { items: nextTags } });
			}, ctx),

		recordOvernightRun: (
			{
				robot,
				game,
				dateKey,
				outcome,
				note,
				disarm,
			}: {
				robot: RobotId;
				game: GameId;
				dateKey: string;
				outcome: OvernightOutcome;
				note: string;
				disarm: boolean;
			},
			ctx: Ctx,
		) =>
			self.tx(async (tx) => {
				const row = await tx.get(games, { robot, game });
				if (row === undefined) return null;
				tx.update(
					games,
					{ robot, game },
					{
						lastRunAt: epochNow(),
						lastRunDateKey: dateKey,
						lastRunOutcome: outcome,
						lastRunNote: note.slice(0, 240),
						...(disarm ? { autoImprove: false } : {}),
					},
				);
				if (disarm && outcome !== "succeeded") {
					tx.delete(upgradeSnapshots, { robot, game, slot: OVERNIGHT_SNAPSHOT_SLOT });
				}
				return null;
			}, ctx),

		// Atomic overnight claim: prevents concurrent scheduler + manual double-dispatch and captures pre-upgrade snapshot.
		claimOvernightRun: (
			{ studio, robot, game, windowKey }: { studio: StudioId; robot: RobotId; game: GameId; windowKey: string },
			ctx: Ctx,
		) =>
			self.tx(async (tx) => {
				const gRow = await tx.get(games, { robot, game });
				if (gRow === undefined || !gRow.autoImprove) {
					return { claimed: false, reason: "not armed", beforeHtml: "" };
				}
				if (
					gRow.lastRunDateKey === windowKey &&
					(gRow.lastRunOutcome === "dispatched" || gRow.lastRunOutcome === "succeeded")
				) {
					return { claimed: false, reason: "already dispatched in this window", beforeHtml: "" };
				}
				const existingUpgrades = (
					await tx.page(
						upgrades,
						query(Upgrades).where((u) => and(eq(u.studio, studio), eq(u.robot, robot))),
						200,
					)
				).items;
				if (existingUpgrades.some((u) => u.game === game && u.status === "pending")) {
					return { claimed: false, reason: "pending upgrade awaiting review", beforeHtml: "" };
				}
				const now = epochNow();
				tx.put(upgradeSnapshots, {
					robot,
					game,
					slot: OVERNIGHT_SNAPSHOT_SLOT,
					beforeHtml: gRow.html,
					afterHash: "",
					createdAt: now,
				});
				tx.update(
					games,
					{ robot, game },
					{
						lastRunAt: now,
						lastRunDateKey: windowKey,
						lastRunOutcome: "dispatched",
						lastRunNote: `Dispatched (${windowKey})`,
					},
				);
				return { claimed: true, reason: "", beforeHtml: gRow.html };
			}, ctx),

		restoreOvernightSnapshot: ({ robot, game }: { robot: RobotId; game: GameId }, ctx: Ctx) =>
			self.tx(async (tx) => {
				const snap = await tx.get(upgradeSnapshots, { robot, game, slot: OVERNIGHT_SNAPSHOT_SLOT });
				if (snap === undefined || snap.beforeHtml === "") return false;
				const gRow = await tx.get(games, { robot, game });
				if (gRow !== undefined && gRow.html !== snap.beforeHtml) {
					tx.update(
						games,
						{ robot, game },
						{
							html: snap.beforeHtml,
							previous: "",
							size: snap.beforeHtml.length,
							undo: false,
							errors: { lines: [] },
							updatedAt: await nextAt(tx, robot),
						},
					);
				}
				tx.delete(upgradeSnapshots, { robot, game, slot: OVERNIGHT_SNAPSHOT_SLOT });
				return true;
			}, ctx),

		armedGamesForOvernight: ({ dateKey }: { dateKey: string }, ctx: Ctx) =>
			self.tx(async (tx) => {
				const allRobots = (await tx.page(robots, query(Robots), 100)).items;
				const out: {
					robot: RobotId;
					workspace: WorkspaceId;
					session: string;
					child: string;
					age: number;
					language: string;
					game: GameId;
					title: string;
					tags: string[];
				}[] = [];
				for (const r of allRobots) {
					if (!r.session) continue;
					const rGames = (
						await tx.page(
							games,
							query(Games).where((g) => eq(g.robot, r.robot)),
							200,
						)
					).items;
					for (const g of rGames) {
						if (!g.autoImprove) continue;
						if (
							g.lastRunDateKey === dateKey &&
							(g.lastRunOutcome === "dispatched" || g.lastRunOutcome === "succeeded")
						) {
							continue;
						}
						out.push({
							robot: r.robot,
							workspace: r.workspace,
							session: r.session,
							child: r.settings.child,
							age: r.settings.age,
							language: r.settings.language,
							game: g.game,
							title: g.title,
							tags: g.tags.items,
						});
					}
				}
				return out;
			}, ctx),

		proposeUpgrade: (
			{
				studio,
				robot,
				game,
				gameTitle,
				featureTitle,
				featureSummary,
				featureTags,
			}: {
				studio: StudioId;
				robot: RobotId;
				game: GameId;
				gameTitle: string;
				featureTitle: string;
				featureSummary: string;
				featureTags: readonly string[];
			},
			ctx: Ctx,
		) =>
			self.tx(async (tx) => {
				const gRow = await tx.get(games, { robot, game });
				if (gRow === undefined) {
					throw refused(`cannot propose upgrade for missing game ${game}`);
				}
				const existingUpgrades = (
					await tx.page(
						upgrades,
						query(Upgrades).where((u) => and(eq(u.studio, studio), eq(u.robot, robot))),
						200,
					)
				).items;
				if (existingUpgrades.some((u) => u.game === game && u.status === "pending")) {
					throw refused(`a pending upgrade already exists for game ${game}`);
				}
				const now = epochNow();
				const cleanTags = [
					...new Set(featureTags.map((t) => sanitizePromptText(t, 32).toLowerCase()).filter((t) => t.length > 0)),
				];
				const row: UpgradeRow = {
					upgrade: crypto.randomUUID().slice(0, 12) as UpgradeId,
					robot,
					game,
					gameTitle,
					featureTitle,
					featureSummary,
					featureTags: cleanTags,
					status: "pending",
					createdAt: now,
					decidedAt: 0 as EpochMs,
				};
				tx.put(upgrades, { studio, ...row, featureTags: { items: cleanTags } });
				// Capture full pre-upgrade snapshot (prefers overnight dispatch baseline over 1-step `previous`) + post-upgrade hash
				const overnightSnap = await tx.get(upgradeSnapshots, { robot, game, slot: OVERNIGHT_SNAPSHOT_SLOT });
				const beforeHtml = overnightSnap?.beforeHtml || gRow.previous;
				if (beforeHtml !== "") {
					tx.put(upgradeSnapshots, {
						robot,
						game,
						slot: row.upgrade,
						beforeHtml,
						afterHash: sha256Hex(gRow.html),
						createdAt: now,
					});
				}
				if (overnightSnap !== undefined) {
					tx.delete(upgradeSnapshots, { robot, game, slot: OVERNIGHT_SNAPSHOT_SLOT });
				}
				// One-shot: disarm Auto-Improve automatically after delivering the overnight feature.
				const studioRow = await tx.get(studios, { studio });
				const { dateKey } = studioClock(studioRow?.settings.schedule.timezone);
				tx.update(
					games,
					{ robot, game },
					{
						autoImprove: false,
						lastRunAt: now,
						lastRunDateKey: gRow.lastRunDateKey || dateKey,
						lastRunOutcome: "succeeded",
						lastRunNote: featureTitle.slice(0, 200),
					},
				);
				// Bounded retention: prune oldest decided upgrades beyond MAX_UPGRADES_PER_STUDIO
				const allUpgrades = (
					await tx.page(
						upgrades,
						query(Upgrades)
							.where((r) => eq(r.studio, studio))
							.orderBy((r) => r.createdAt, "desc"),
						MAX_UPGRADES_PER_STUDIO + 40,
					)
				).items;
				if (allUpgrades.length > MAX_UPGRADES_PER_STUDIO) {
					for (const old of allUpgrades.slice(MAX_UPGRADES_PER_STUDIO)) {
						if (old.status !== "pending") {
							tx.delete(upgrades, { studio, robot: old.robot, upgrade: old.upgrade });
							tx.delete(upgradeSnapshots, { robot: old.robot, game: old.game, slot: old.upgrade });
						}
					}
				}
				return row;
			}, ctx),

		decideUpgrade: (
			{ studio, robot, upgrade, keep }: { studio: StudioId; robot: RobotId; upgrade: UpgradeId; keep: boolean },
			ctx: Ctx,
		) =>
			self.tx(async (tx) => {
				const row = await tx.get(upgrades, { studio, robot, upgrade });
				if (row === undefined) throw refused(`no upgrade ${upgrade}`);
				// Idempotent guard: never double-bump preferences or flip an already-decided upgrade.
				if (row.status !== "pending") return toUpgradeRow(row);
				const status: UpgradeStatus = keep ? "kept" : "reverted";
				const decidedAt = epochNow();
				const snap = await tx.get(upgradeSnapshots, { robot, game: row.game, slot: upgrade });
				// Deterministic rollback: restore true pre-upgrade snapshot (survives multi-edit upgrades; protects newer kid edits!)
				if (!keep) {
					const gRow = await tx.get(games, { robot, game: row.game });
					if (snap !== undefined && snap.beforeHtml !== "") {
						if (gRow !== undefined) {
							if (snap.afterHash !== "" && sha256Hex(gRow.html) !== snap.afterHash) {
								throw refused(
									"game was modified after this upgrade; revert refused to protect newer edits (keep the upgrade instead)",
								);
							}
							tx.update(
								games,
								{ robot, game: row.game },
								{
									html: snap.beforeHtml,
									previous: "",
									size: snap.beforeHtml.length,
									undo: false,
									errors: { lines: [] },
									updatedAt: await nextAt(tx, robot),
								},
							);
						}
					} else if (gRow !== undefined && gRow.previous !== "") {
						tx.update(
							games,
							{ robot, game: row.game },
							{
								html: gRow.previous,
								previous: "",
								size: gRow.previous.length,
								undo: false,
								errors: { lines: [] },
								updatedAt: await nextAt(tx, robot),
							},
						);
					}
				}
				if (snap !== undefined) {
					tx.delete(upgradeSnapshots, { robot, game: row.game, slot: upgrade });
				}
				tx.update(upgrades, { studio, robot, upgrade }, { status, decidedAt });
				for (const tag of row.featureTags.items) {
					const clean = sanitizePromptText(tag, 32).toLowerCase();
					if (!clean) continue;
					await bumpPreference(tx, studio, robot, clean, keep ? 2 : -2, keep ? 1 : 0, keep ? 0 : 1);
				}
				return toUpgradeRow({ ...row, status, decidedAt });
			}, ctx),

		recordPreference: (
			{ studio, robot, tag, delta }: { studio: StudioId; robot: RobotId; tag: string; delta: number },
			ctx: Ctx,
		) => self.tx((tx) => bumpPreference(tx, studio, robot, tag, delta), ctx),

		addIdea: (
			{
				studio,
				robot,
				title,
				emoji,
				tags,
				notes,
			}: {
				studio: StudioId;
				robot: RobotId;
				title: string;
				emoji: string;
				tags: readonly string[];
				notes: string;
			},
			ctx: Ctx,
		) =>
			self.tx(async (tx) => {
				const now = epochNow();
				const row: IdeaRow = {
					idea: crypto.randomUUID().slice(0, 12) as IdeaId,
					robot,
					title,
					emoji,
					tags: [...tags],
					notes,
					status: "idea",
					stars: 0,
					createdAt: now,
					updatedAt: now,
				};
				tx.put(ideas, { studio, ...row, tags: { items: [...tags] } });
				return row;
			}, ctx),

		updateIdea: (
			{
				studio,
				robot,
				idea,
				status,
				notes,
				tags,
			}: {
				studio: StudioId;
				robot: RobotId;
				idea: IdeaId;
				status: IdeaStatus | null;
				notes: string | null;
				tags: readonly string[] | null;
			},
			ctx: Ctx,
		) =>
			self.tx(async (tx) => {
				const row = await tx.get(ideas, { studio, robot, idea });
				if (row === undefined) throw refused(`no idea ${idea}`);
				const next: IdeaRow = {
					idea,
					robot,
					title: row.title,
					emoji: row.emoji,
					tags: tags ? [...tags] : row.tags.items,
					notes: notes ?? row.notes,
					status: status ?? row.status,
					stars: row.stars,
					createdAt: row.createdAt,
					updatedAt: epochNow(),
				};
				tx.update(
					ideas,
					{ studio, robot, idea },
					{ status: next.status, notes: next.notes, tags: { items: [...next.tags] }, updatedAt: next.updatedAt },
				);
				return next;
			}, ctx),

		starIdea: ({ studio, robot, idea }: { studio: StudioId; robot: RobotId; idea: IdeaId }, ctx: Ctx) =>
			self.tx(async (tx) => {
				const row = await tx.get(ideas, { studio, robot, idea });
				if (row === undefined) throw refused(`no idea ${idea}`);
				const stars = row.stars + 1;
				const updatedAt = epochNow();
				tx.update(ideas, { studio, robot, idea }, { stars, updatedAt });
				return toIdeaRow({ ...row, stars, updatedAt });
			}, ctx),

		removeIdea: ({ studio, robot, idea }: { studio: StudioId; robot: RobotId; idea: IdeaId }, ctx: Ctx) =>
			self.tx(async (tx) => {
				tx.delete(ideas, { studio, robot, idea });
				return null;
			}, ctx),

		recordAudit: (
			{
				studio,
				robot,
				gameTitle,
				html,
				extraBlocklist,
			}: {
				studio: StudioId;
				robot: RobotId;
				gameTitle: string;
				html: string;
				extraBlocklist: readonly string[];
			},
			ctx: Ctx,
		) =>
			self.tx(async (tx) => {
				const settings = await studioSettingsOf(tx, studio);
				const res = analyzeGameHtml(html, settings, [...extraBlocklist]);
				const row: AuditRow = {
					audit: crypto.randomUUID().slice(0, 12) as AuditId,
					robot,
					gameTitle,
					grade: res.grade,
					score: res.score,
					findings: [...res.findings],
					sizeKb: res.sizeKb,
					auditedAt: epochNow(),
				};
				tx.put(audits, { studio, ...row, findings: { items: [...res.findings] } });
				const allAudits = (
					await tx.page(
						audits,
						query(Audits)
							.where((r) => eq(r.studio, studio))
							.orderBy((r) => r.auditedAt, "desc"),
						MAX_AUDITS_PER_STUDIO + 40,
					)
				).items;
				if (allAudits.length > MAX_AUDITS_PER_STUDIO) {
					for (const old of allAudits.slice(MAX_AUDITS_PER_STUDIO)) {
						tx.delete(audits, { studio, robot: old.robot, audit: old.audit });
					}
				}
				return row;
			}, ctx),

		// Built-in Pixel Forge SQLite cache (bounded FIFO eviction protecting sprites referenced by current, undo, and upgrade snapshots)
		getForgedPng: ({ hash }: { hash: string }, ctx: Ctx) =>
			self.tx(async (tx) => (await tx.get(forgedAssets, { hash }))?.pngB64 ?? null, ctx),

		putForgedPng: async ({ hash, pngB64 }: { hash: string; pngB64: string }, ctx: Ctx) => {
			const shouldEvict = Date.now() - lastForgeEvictAt >= 60_000;
			await self.tx(async (tx) => {
				tx.put(forgedAssets, { hash, pngB64, createdAt: epochNow() });
				if (!shouldEvict) return null;
				const oldest = (
					await tx.page(
						forgedAssets,
						query(ForgedAssets).orderBy((r) => r.createdAt, "asc"),
						MAX_FORGED_CACHE + 250,
					)
				).items;
				if (oldest.length > MAX_FORGED_CACHE) {
					const referenced = new Set<string>([hash.toLowerCase()]);
					const refRe = /pf-([0-9a-f]{16})\.png/gi;
					const collectRefs = (html: string) => {
						if (!html) return;
						for (const m of html.matchAll(refRe)) {
							if (m[1]) referenced.add(m[1].toLowerCase());
						}
					};
					const savedGames = (await tx.page(games, query(Games), 500)).items;
					for (const g of savedGames) {
						collectRefs(g.html);
						collectRefs(g.previous);
					}
					const savedSnaps = (await tx.page(upgradeSnapshots, query(UpgradeSnapshots), 200)).items;
					for (const s of savedSnaps) {
						collectRefs(s.beforeHtml);
					}
					let drop = oldest.length - MAX_FORGED_CACHE;
					for (const entry of oldest) {
						if (drop <= 0) break;
						if (referenced.has(entry.hash.toLowerCase())) continue;
						tx.delete(forgedAssets, { hash: entry.hash });
						drop--;
					}
				}
				return null;
			}, ctx);
			if (shouldEvict) lastForgeEvictAt = Date.now();
			return null;
		},
	};
}
