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
	lt,
	query,
	type WorkspaceId,
} from "@earendil-works/pi-roam/v1";
import {
	analyzeGameHtml,
	buildSurpriseBrief,
	classifyModelError,
	isSafeAssetBaseUrl,
	sanitizePromptText,
	studioClock,
	validateOutboundServiceUrl,
} from "../audit.ts";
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
	Studios,
	Surprises,
	UpgradeSnapshots,
	Upgrades,
} from "./schema.ts";

const MAX_AUDITS_PER_STUDIO = 200;
const MAX_SURPRISES_PER_STUDIO = 100;
const MAX_UPGRADES_PER_STUDIO = 200;
const MAX_DAILY_QUOTAS_PER_STUDIO = 365;
const MAX_IDEAS_PER_STUDIO = 300;
const MAX_PREFERENCES_PER_STUDIO = 400;
const ACTIVE_SURPRISE_WINDOW_MS = 4 * 60_000;
const OVERNIGHT_SNAPSHOT_SLOT = "overnight";

function definedPatch<T extends object>(changes: T): Partial<T> {
	return Object.fromEntries(Object.entries(changes).filter(([, v]) => v !== undefined)) as Partial<T>;
}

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
	let forgeEvictRunning = false;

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
				// Delete all upgrade snapshots belonging to this studio's upgrades so no 512 KB blobs are orphaned.
				for (let rounds = 0; rounds < 50; rounds++) {
					const batch = (
						await tx.page(
							upgrades,
							query(Upgrades).where((r) => eq(r.studio, studio)),
							200,
						)
					).items;
					if (batch.length === 0) break;
					for (const u of batch) {
						tx.delete(upgradeSnapshots, { robot: u.robot, game: u.game, slot: u.upgrade });
						tx.delete(upgrades, { studio, robot: u.robot, upgrade: u.upgrade });
					}
					if (batch.length < 200) break;
				}
				tx.delete(studios, { studio });
				tx.delete(health, { studio });
				tx.deleteWhere(dailyQuotas, (r) => eq(r.studio, studio));
				tx.deleteWhere(ideas, (r) => eq(r.studio, studio));
				tx.deleteWhere(upgrades, (r) => eq(r.studio, studio));
				tx.deleteWhere(surprises, (r) => eq(r.studio, studio));
				tx.deleteWhere(preferences, (r) => eq(r.studio, studio));
				tx.deleteWhere(audits, (r) => eq(r.studio, studio));
				// If no studios remain, also purge any leftover overnight dispatch snapshots.
				const remaining = (await tx.page(studios, query(Studios), 1)).items;
				if (remaining.length === 0) {
					tx.deleteWhere(upgradeSnapshots, (r) => eq(r.slot, OVERNIGHT_SNAPSHOT_SLOT));
				}
				return null;
			}, ctx),

		updateStudioSettings: ({ studio, settings }: { studio: StudioId; settings: PipelineSettings }, ctx: Ctx) =>
			self.tx(async (tx) => {
				tx.put(studios, { studio, settings, updatedAt: epochNow() });
				return settings;
			}, ctx),

		patchStudioSettings: ({ studio, patch }: { studio: StudioId; patch: Partial<PipelineSettings> }, ctx: Ctx) =>
			self.tx(async (tx) => {
				const cur = await studioSettingsOf(tx, studio);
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
					...definedPatch(patch),
					schedule: patch.schedule ?? cur.schedule,
					modelRouting: patch.modelRouting ?? cur.modelRouting,
					sidecars: {
						assetApiUrl: safeApi,
						assetBaseUrl: nextSidecars.assetBaseUrl.trim().replace(/\/+$/, ""),
					},
				};
				tx.put(studios, { studio, settings: next, updatedAt: epochNow() });
				return next;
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
				const quotaPage = (
					await tx.page(
						dailyQuotas,
						query(DailyQuotas)
							.where((r) => eq(r.studio, studio))
							.orderBy((r) => r.updatedAt, "desc"),
						MAX_DAILY_QUOTAS_PER_STUDIO + 1,
					)
				).items;
				if (quotaPage.length > MAX_DAILY_QUOTAS_PER_STUDIO) {
					const cutoff = quotaPage[MAX_DAILY_QUOTAS_PER_STUDIO - 1]!.updatedAt;
					const stale = (
						await tx.page(
							dailyQuotas,
							query(DailyQuotas)
								.where((r) => and(eq(r.studio, studio), lt(r.updatedAt, cutoff)))
								.orderBy((r) => r.updatedAt, "desc"),
							100,
						)
					).items;
					for (const old of stale) {
						tx.delete(dailyQuotas, { studio, robot: old.robot, dateKey: old.dateKey });
					}
				}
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
				const activeCutoff = Date.now() - ACTIVE_SURPRISE_WINDOW_MS;
				const recentSurprises = (
					await tx.page(
						surprises,
						query(Surprises)
							.where((r) => and(eq(r.studio, studio), eq(r.robot, robot)))
							.orderBy((r) => r.createdAt, "desc"),
						25,
					)
				).items;
				// Auto-expire stale pending/building surprises aligned with ACTIVE_SURPRISE_WINDOW_MS (4 min).
				let inFlight = 0;
				for (const s of recentSurprises) {
					if (s.status !== "pending" && s.status !== "building") continue;
					if (s.createdAt < activeCutoff) {
						tx.update(surprises, { studio, robot, surprise: s.surprise }, { status: "dismissed" });
					} else {
						inFlight++;
					}
				}
				if (q.limit > 0 && inFlight >= q.remaining) {
					throw invalid(
						"args",
						`Daily new-game limit reached (${q.used} created + ${inFlight} in progress / ${q.effectiveLimit} today).`,
					);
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
				// Bounded retention: paginate beyond MAX_SURPRISES_PER_STUDIO so non-terminal rows never stall pruning.
				const newestSurprises = (
					await tx.page(
						surprises,
						query(Surprises)
							.where((r) => eq(r.studio, studio))
							.orderBy((r) => r.createdAt, "desc"),
						MAX_SURPRISES_PER_STUDIO + 1,
					)
				).items;
				if (newestSurprises.length > MAX_SURPRISES_PER_STUDIO) {
					let cursor = newestSurprises[MAX_SURPRISES_PER_STUDIO - 1]!.createdAt;
					for (let round = 0; round < 5; round++) {
						const older = (
							await tx.page(
								surprises,
								query(Surprises)
									.where((r) => and(eq(r.studio, studio), lt(r.createdAt, cursor)))
									.orderBy((r) => r.createdAt, "desc"),
								100,
							)
						).items;
						if (older.length === 0) break;
						for (const old of older) {
							if (old.status === "done" || old.status === "dismissed" || old.createdAt < activeCutoff) {
								tx.delete(surprises, { studio, robot: old.robot, surprise: old.surprise });
							}
						}
						if (older.length < 100) break;
						cursor = older.at(-1)!.createdAt;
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
				onlyIfDispatched,
				restoreSnapshot,
				keepSnapshot,
			}: {
				robot: RobotId;
				game: GameId;
				dateKey: string;
				outcome: OvernightOutcome;
				note: string;
				disarm: boolean;
				onlyIfDispatched?: boolean;
				restoreSnapshot?: boolean;
				keepSnapshot?: boolean;
			},
			ctx: Ctx,
		) =>
			self.tx(async (tx) => {
				const row = await tx.get(games, { robot, game });
				if (row === undefined) return false;
				// Guard watchdog/reconciliation writes so already-succeeded or already-decided upgrades are never clobbered.
				if (onlyIfDispatched === true && (row.lastRunDateKey !== dateKey || row.lastRunOutcome !== "dispatched")) {
					return false;
				}
				const snap = await tx.get(upgradeSnapshots, { robot, game, slot: OVERNIGHT_SNAPSHOT_SLOT });
				const shouldRestore =
					restoreSnapshot === true && snap !== undefined && snap.beforeHtml !== "" && row.html !== snap.beforeHtml;
				const restoredAt = shouldRestore ? await nextAt(tx, robot) : undefined;
				const now = epochNow();
				const recordedRunAt = now >= row.updatedAt ? now : row.updatedAt;
				// Atomically restore pre-upgrade snapshot BEFORE deleting it on failed/idle aborts (keeping undo history!).
				tx.update(
					games,
					{ robot, game },
					{
						lastRunAt: recordedRunAt,
						lastRunDateKey: dateKey,
						lastRunOutcome: outcome,
						lastRunNote: note.slice(0, 240),
						...(disarm ? { autoImprove: false } : {}),
						...(shouldRestore && snap !== undefined && restoredAt !== undefined
							? {
									html: snap.beforeHtml,
									previous: row.html,
									size: Buffer.byteLength(snap.beforeHtml, "utf8"),
									undo: true,
									errors: { lines: [] },
									updatedAt: restoredAt,
								}
							: {}),
					},
				);
				if (keepSnapshot === true && snap !== undefined) {
					// Record the post-timeout HTML hash so `restoreOvernightSnapshot` can detect any later interactive edits.
					tx.put(upgradeSnapshots, {
						robot,
						game,
						slot: OVERNIGHT_SNAPSHOT_SLOT,
						beforeHtml: snap.beforeHtml,
						afterHash: sha256Hex(row.html),
						createdAt: snap.createdAt,
					});
				} else if (keepSnapshot !== true && (restoreSnapshot === true || (disarm && outcome !== "succeeded"))) {
					tx.delete(upgradeSnapshots, { robot, game, slot: OVERNIGHT_SNAPSHOT_SLOT });
				}
				return true;
			}, ctx),

		staleOvernightRuns: ({ maxAgeMs }: { maxAgeMs: number }, ctx: Ctx) =>
			self.tx(async (tx) => {
				const now = Date.now();
				const cutoff = now - Math.max(0, maxAgeMs);
				const dispatched = (
					await tx.page(
						games,
						query(Games).where((g) => eq(g.lastRunOutcome, "dispatched")),
						100,
					)
				).items;
				const stale: { robot: RobotId; game: GameId; dateKey: string; lastRunAt: EpochMs }[] = [];
				const seenKeys = new Set<string>();
				for (const g of dispatched) {
					if (g.lastRunAt <= cutoff) {
						stale.push({ robot: g.robot, game: g.game, dateKey: g.lastRunDateKey, lastRunAt: g.lastRunAt });
						seenKeys.add(`${g.robot}\0${g.game}`);
					}
				}
				// Surface kept non-dispatched `"overnight"` snapshots immediately (without blind deletion!) so
				// `reconcileStaleOvernightRuns` preserves them while `runKind === "busy"` and reconciles them promptly
				// once `runKind !== "busy"` instead of leaving them lingering after idle.
				const snaps = (
					await tx.page(
						upgradeSnapshots,
						query(UpgradeSnapshots).where((s) => eq(s.slot, OVERNIGHT_SNAPSHOT_SLOT)),
						100,
					)
				).items;
				for (const s of snaps) {
					const gRow = await tx.get(games, { robot: s.robot, game: s.game });
					if (gRow === undefined) {
						tx.delete(upgradeSnapshots, { robot: s.robot, game: s.game, slot: OVERNIGHT_SNAPSHOT_SLOT });
						continue;
					}
					if (gRow.lastRunOutcome === "dispatched") continue;
					if (gRow.lastRunOutcome === "succeeded") {
						if (s.createdAt <= cutoff) {
							tx.delete(upgradeSnapshots, { robot: s.robot, game: s.game, slot: OVERNIGHT_SNAPSHOT_SLOT });
						}
						continue;
					}
					const gameUpgrades = (
						await tx.page(
							upgrades,
							query(Upgrades).where((u) => and(eq(u.robot, s.robot), eq(u.game, s.game))),
							200,
						)
					).items;
					if (gameUpgrades.some((u) => u.status === "pending")) {
						tx.delete(upgradeSnapshots, { robot: s.robot, game: s.game, slot: OVERNIGHT_SNAPSHOT_SLOT });
						continue;
					}
					const key = `${s.robot}\0${s.game}`;
					if (!seenKeys.has(key)) {
						seenKeys.add(key);
						stale.push({
							robot: s.robot,
							game: s.game,
							dateKey: gRow.lastRunDateKey,
							lastRunAt: s.createdAt,
						});
					}
				}
				return stale;
			}, ctx),

		// Atomic overnight claim: enforces max 1 in-flight overnight game per robot and captures pre-upgrade snapshot.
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
				const robotInFlight = (
					await tx.page(
						games,
						query(Games).where((g) => and(eq(g.robot, robot), eq(g.lastRunOutcome, "dispatched"))),
						5,
					)
				).items;
				if (robotInFlight.some((g) => g.game !== game)) {
					return {
						claimed: false,
						reason: "another overnight run already in flight for this lab",
						beforeHtml: "",
					};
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
				if (snap === undefined) return false;
				const gRow = await tx.get(games, { robot, game });
				const gameUpgrades = (
					await tx.page(
						upgrades,
						query(Upgrades).where((u) => and(eq(u.robot, robot), eq(u.game, game))),
						200,
					)
				).items;
				const hasPending = gameUpgrades.some((u) => u.status === "pending");
				if (hasPending || gRow === undefined || gRow.lastRunOutcome === "succeeded" || snap.beforeHtml === "") {
					tx.delete(upgradeSnapshots, { robot, game, slot: OVERNIGHT_SNAPSHOT_SLOT });
					return false;
				}
				// Guard against post-timeout interactive edits so reconciliation never overwrites newer user/agent edits.
				const modifiedAfterTimeout =
					(gRow.lastRunOutcome !== "dispatched" && gRow.lastRunAt > 0 && gRow.updatedAt > gRow.lastRunAt) ||
					(snap.afterHash !== "" && sha256Hex(gRow.html) !== snap.afterHash);
				if (modifiedAfterTimeout) {
					tx.delete(upgradeSnapshots, { robot, game, slot: OVERNIGHT_SNAPSHOT_SLOT });
					return false;
				}
				if (gRow.html !== snap.beforeHtml) {
					// Preserve `previous: gRow.html, undo: true` so nothing is ever irreversibly destroyed.
					tx.update(
						games,
						{ robot, game },
						{
							html: snap.beforeHtml,
							previous: gRow.html,
							size: Buffer.byteLength(snap.beforeHtml, "utf8"),
							undo: true,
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
				const overnightSnap = await tx.get(upgradeSnapshots, { robot, game, slot: OVERNIGHT_SNAPSHOT_SLOT });
				const beforeHtml = overnightSnap?.beforeHtml || gRow.previous;
				if (beforeHtml !== "" && gRow.html === beforeHtml) {
					throw refused(`no changes detected in game ${game}: edit the game before proposing an upgrade`);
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
				// Bounded retention: paginate beyond MAX_UPGRADES_PER_STUDIO so pending rows never stall pruning.
				const newestUpgrades = (
					await tx.page(
						upgrades,
						query(Upgrades)
							.where((r) => eq(r.studio, studio))
							.orderBy((r) => r.createdAt, "desc"),
						MAX_UPGRADES_PER_STUDIO + 1,
					)
				).items;
				if (newestUpgrades.length > MAX_UPGRADES_PER_STUDIO) {
					let cursor = newestUpgrades[MAX_UPGRADES_PER_STUDIO - 1]!.createdAt;
					for (let round = 0; round < 5; round++) {
						const older = (
							await tx.page(
								upgrades,
								query(Upgrades)
									.where((r) => and(eq(r.studio, studio), lt(r.createdAt, cursor)))
									.orderBy((r) => r.createdAt, "desc"),
								100,
							)
						).items;
						if (older.length === 0) break;
						for (const old of older) {
							if (old.status !== "pending") {
								tx.delete(upgrades, { studio, robot: old.robot, upgrade: old.upgrade });
								tx.delete(upgradeSnapshots, { robot: old.robot, game: old.game, slot: old.upgrade });
							}
						}
						if (older.length < 100) break;
						cursor = older.at(-1)!.createdAt;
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
				// Deterministic rollback: restore true pre-upgrade snapshot (idempotent if already at beforeHtml; never unguarded `previous`).
				if (!keep && snap !== undefined && snap.beforeHtml !== "") {
					const gRow = await tx.get(games, { robot, game: row.game });
					if (gRow !== undefined && gRow.html !== snap.beforeHtml) {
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
								size: Buffer.byteLength(snap.beforeHtml, "utf8"),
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
		) =>
			self.tx(async (tx) => {
				const row = await bumpPreference(tx, studio, robot, tag, delta);
				const newestPrefs = (
					await tx.page(
						preferences,
						query(Preferences)
							.where((r) => eq(r.studio, studio))
							.orderBy((r) => r.updatedAt, "desc"),
						MAX_PREFERENCES_PER_STUDIO + 1,
					)
				).items;
				if (newestPrefs.length > MAX_PREFERENCES_PER_STUDIO) {
					const cutoff = newestPrefs[MAX_PREFERENCES_PER_STUDIO - 1]!.updatedAt;
					const older = (
						await tx.page(
							preferences,
							query(Preferences)
								.where((r) => and(eq(r.studio, studio), lt(r.updatedAt, cutoff)))
								.orderBy((r) => r.updatedAt, "desc"),
							100,
						)
					).items;
					for (const old of older) {
						tx.delete(preferences, { studio, robot: old.robot, tag: old.tag });
					}
				}
				return row;
			}, ctx),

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
				const newestIdeas = (
					await tx.page(
						ideas,
						query(Ideas)
							.where((r) => eq(r.studio, studio))
							.orderBy((r) => r.updatedAt, "desc"),
						MAX_IDEAS_PER_STUDIO + 1,
					)
				).items;
				if (newestIdeas.length > MAX_IDEAS_PER_STUDIO) {
					const cutoff = newestIdeas[MAX_IDEAS_PER_STUDIO - 1]!.updatedAt;
					const older = (
						await tx.page(
							ideas,
							query(Ideas)
								.where((r) => and(eq(r.studio, studio), lt(r.updatedAt, cutoff)))
								.orderBy((r) => r.updatedAt, "desc"),
							100,
						)
					).items;
					for (const old of older) {
						tx.delete(ideas, { studio, robot: old.robot, idea: old.idea });
					}
				}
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
				// Never persist raw matched blocklist terms into viewer-readable Audits.findings.
				const res = analyzeGameHtml(html, settings, [...extraBlocklist], { redactTerms: true });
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

		// Built-in Pixel Forge SQLite cache (serialized, paginated eviction protecting ALL referenced games & snapshots)
		getForgedPng: ({ hash }: { hash: string }, ctx: Ctx) =>
			self.tx(async (tx) => (await tx.get(forgedAssets, { hash }))?.pngB64 ?? null, ctx),

		putForgedPng: async ({ hash, pngB64 }: { hash: string; pngB64: string }, ctx: Ctx) => {
			await self.tx(async (tx) => {
				tx.put(forgedAssets, { hash, pngB64, createdAt: epochNow() });
				return null;
			}, ctx);

			if (forgeEvictRunning || Date.now() - lastForgeEvictAt < 60_000) return null;
			forgeEvictRunning = true;
			try {
				const scanStartedAt = epochNow();
				// Fast check: only scan Games/UpgradeSnapshots if ForgedAssets actually exceeds MAX_FORGED_CACHE.
				const headCheck = await self.tx(
					async (tx) =>
						(
							await tx.page(
								forgedAssets,
								query(ForgedAssets).orderBy((r) => r.createdAt, "desc"),
								MAX_FORGED_CACHE + 1,
							)
						).items.map((r) => ({ hash: r.hash, createdAt: r.createdAt })),
					ctx,
				);
				if (headCheck.length <= MAX_FORGED_CACHE) return null;

				const cutoffAt = headCheck[MAX_FORGED_CACHE - 1]!.createdAt;
				const referenced = new Set<string>([hash.toLowerCase()]);
				const refRe = /pf-([0-9a-f]{16})\.png/gi;
				const collectRefs = (html: string) => {
					if (!html) return;
					for (const m of html.matchAll(refRe)) {
						if (m[1]) referenced.add(m[1].toLowerCase());
					}
				};

				// Paginate ALL games per robot in small 20-row batches (never 500-row ~512 MB fetch or hard cap at 500!).
				const allRobots = await self.tx(
					async (tx) => (await tx.page(robots, query(Robots), 500)).items.map((r) => r.robot),
					ctx,
				);
				for (const robotId of allRobots) {
					let cursor: EpochMs | undefined;
					for (let round = 0; round < 500; round++) {
						const batch = await self.tx(
							async (tx) =>
								(
									await tx.page(
										games,
										cursor === undefined
											? query(Games)
													.where((r) => eq(r.robot, robotId))
													.orderBy((r) => r.updatedAt, "desc")
											: query(Games)
													.where((r) => and(eq(r.robot, robotId), lt(r.updatedAt, cursor!)))
													.orderBy((r) => r.updatedAt, "desc"),
										20,
									)
								).items,
							ctx,
						);
						for (const g of batch) {
							collectRefs(g.html);
							collectRefs(g.previous);
						}
						if (batch.length < 20) break;
						cursor = batch.at(-1)!.updatedAt;
					}
				}

				// Paginate ALL UpgradeSnapshots in small 20-row batches (never hard-capped at 200!).
				let snapCursor: EpochMs | undefined;
				for (let round = 0; round < 500; round++) {
					const batch = await self.tx(
						async (tx) =>
							(
								await tx.page(
									upgradeSnapshots,
									snapCursor === undefined
										? query(UpgradeSnapshots).orderBy((r) => r.createdAt, "desc")
										: query(UpgradeSnapshots)
												.where((r) => lt(r.createdAt, snapCursor!))
												.orderBy((r) => r.createdAt, "desc"),
									20,
								)
							).items,
						ctx,
					);
					for (const s of batch) collectRefs(s.beforeHtml);
					if (batch.length < 20) break;
					const nextCursor = batch.at(-1)!.createdAt;
					if (snapCursor !== undefined && nextCursor >= snapCursor) break;
					snapCursor = nextCursor;
				}

				// Collect ALL excess candidates beyond MAX_FORGED_CACHE (no 250/min eviction cap!).
				const candidates: { readonly hash: string; readonly createdAt: EpochMs }[] = [];
				const seenHashes = new Set<string>();
				for (const item of headCheck.slice(MAX_FORGED_CACHE)) {
					if (!seenHashes.has(item.hash)) {
						seenHashes.add(item.hash);
						candidates.push(item);
					}
				}
				let assetCursor = cutoffAt;
				for (let round = 0; round < 100; round++) {
					const page = await self.tx(
						async (tx) =>
							(
								await tx.page(
									forgedAssets,
									query(ForgedAssets)
										.where((r) => lt(r.createdAt, assetCursor))
										.orderBy((r) => r.createdAt, "desc"),
									200,
								)
							).items.map((r) => ({ hash: r.hash, createdAt: r.createdAt })),
						ctx,
					);
					for (const item of page) {
						if (!seenHashes.has(item.hash)) {
							seenHashes.add(item.hash);
							candidates.push(item);
						}
					}
					if (page.length < 200) break;
					const nextCursor = page.at(-1)!.createdAt;
					if (nextCursor >= assetCursor) break;
					assetCursor = nextCursor;
				}

				// Evict unreferenced excess entries in bounded write transactions, protecting any game saved mid-scan.
				for (let i = 0; i < candidates.length; i += 100) {
					const slice = candidates.slice(i, i + 100);
					await self.tx(async (tx) => {
						for (const robotId of allRobots) {
							const newest = (
								await tx.page(
									games,
									query(Games)
										.where((r) => eq(r.robot, robotId))
										.orderBy((r) => r.updatedAt, "desc"),
									3,
								)
							).items;
							for (const g of newest) {
								if (g.updatedAt >= scanStartedAt) {
									collectRefs(g.html);
									collectRefs(g.previous);
								}
							}
						}
						for (const entry of slice) {
							if (entry.createdAt >= scanStartedAt) continue;
							if (referenced.has(entry.hash.toLowerCase())) continue;
							tx.delete(forgedAssets, { hash: entry.hash });
						}
						return null;
					}, ctx);
				}
			} finally {
				forgeEvictRunning = false;
				lastForgeEvictAt = Date.now();
			}
			return null;
		},
	};
}
