// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Marsmensch <928334+Marsmensch@users.noreply.github.com>
// Robot, Game, and Speech SQLite mutation handlers for `ArcadeStore`.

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
import type { ModelChoice } from "@earendil-works/pi-roam/v1/harness";
import { studioClock } from "../audit.ts";
import {
	DEFAULT_VOICE_PROFILE,
	defaultStudioSettings,
	ERRORS_MAX,
	GAME_MAX,
	type GameId,
	HEALTHY_STUDIO,
	type LabSettings,
	type RobotId,
	type VoiceProfile,
} from "../contract.ts";
import { validateGameHtmlOnServer } from "../server-validator.ts";
import {
	applyUniqueEdit,
	refused,
	type StoreHelpers,
	type StoreSelf,
	type StoreTables,
	sha256Hex,
	stringList,
} from "./mappers.ts";
import { DailyQuotas, Games, Surprises } from "./schema.ts";

const ACTIVE_SURPRISE_WINDOW_MS = 4 * 60_000;
const MAX_DAILY_QUOTAS_PER_STUDIO = 365;
const OVERNIGHT_SNAPSHOT_SLOT = "overnight";

function definedPatch<T extends object>(changes: T): Partial<T> {
	return Object.fromEntries(Object.entries(changes).filter(([, v]) => v !== undefined)) as Partial<T>;
}

export function buildRobotGameMethods(self: StoreSelf, tables: StoreTables, helpers: StoreHelpers) {
	const {
		robots,
		games,
		speeches,
		health,
		dailyQuotas,
		ideas,
		upgrades,
		surprises,
		preferences,
		audits,
		upgradeSnapshots,
		voiceProfiles,
	} = tables;
	const { nextAt, mustRobot, mustGame, firstStudio, computeQuota } = helpers;

	return {
		putRobot: (
			{
				robot,
				workspace,
				settings,
				startModel,
			}: {
				robot: RobotId;
				workspace: WorkspaceId;
				settings: LabSettings;
				startModel: ModelChoice | null;
			},
			ctx: Ctx,
		) =>
			self.tx(async (tx) => {
				tx.put(robots, { robot, workspace, session: "", showing: "", settings, startModel });
				return null;
			}, ctx),

		setSession: ({ robot, session }: { robot: RobotId; session: string }, ctx: Ctx) =>
			self.tx(async (tx) => {
				await mustRobot(tx, robot);
				tx.update(robots, { robot }, { session });
				return null;
			}, ctx),

		setShowing: ({ robot, showing }: { robot: RobotId; showing: string }, ctx: Ctx) =>
			self.tx(async (tx) => {
				await mustRobot(tx, robot);
				tx.update(robots, { robot }, { showing });
				return null;
			}, ctx),

		setSettings: ({ robot, settings }: { robot: RobotId; settings: LabSettings }, ctx: Ctx) =>
			self.tx(async (tx) => {
				await mustRobot(tx, robot);
				tx.update(robots, { robot }, { settings });
				return null;
			}, ctx),

		patchRobotSettings: ({ robot, patch }: { robot: RobotId; patch: Partial<LabSettings> }, ctx: Ctx) =>
			self.tx(async (tx) => {
				const row = await mustRobot(tx, robot);
				const settings: LabSettings = { ...row.settings, ...definedPatch(patch) };
				tx.update(robots, { robot }, { settings });
				return settings;
			}, ctx),

		setVoiceProfile: ({ robot, profile }: { robot: RobotId; profile: VoiceProfile }, ctx: Ctx) =>
			self.tx(async (tx) => {
				await mustRobot(tx, robot);
				tx.put(voiceProfiles, { robot, profile, updatedAt: epochNow() });
				return null;
			}, ctx),

		patchVoiceProfile: ({ robot, patch }: { robot: RobotId; patch: Partial<VoiceProfile> }, ctx: Ctx) =>
			self.tx(async (tx) => {
				await mustRobot(tx, robot);
				const cur = (await tx.get(voiceProfiles, { robot }))?.profile ?? DEFAULT_VOICE_PROFILE;
				const profile: VoiceProfile = { ...cur, ...definedPatch(patch) };
				tx.put(voiceProfiles, { robot, profile, updatedAt: epochNow() });
				return profile;
			}, ctx),

		clearRobot: ({ robot }: { robot: RobotId }, ctx: Ctx) =>
			self.tx(async (tx) => {
				tx.deleteWhere(games, (r) => eq(r.robot, robot));
				tx.deleteWhere(dailyQuotas, (r) => eq(r.robot, robot));
				tx.deleteWhere(ideas, (r) => eq(r.robot, robot));
				tx.deleteWhere(upgrades, (r) => eq(r.robot, robot));
				tx.deleteWhere(surprises, (r) => eq(r.robot, robot));
				tx.deleteWhere(preferences, (r) => eq(r.robot, robot));
				tx.deleteWhere(audits, (r) => eq(r.robot, robot));
				tx.deleteWhere(upgradeSnapshots, (r) => eq(r.robot, robot));
				tx.delete(voiceProfiles, { robot });
				const studioRow = await firstStudio(tx);
				if (studioRow !== undefined) {
					const hRow = await tx.get(health, { studio: studioRow.studio });
					if (hRow?.health.robot === robot) {
						tx.put(health, { studio: studioRow.studio, health: HEALTHY_STUDIO });
					}
				}
				tx.delete(robots, { robot });
				return null;
			}, ctx),

		// Atomic saveGame: checks duplicate HTML/title AND checks + consumes daily quota inside ONE transaction.
		saveGame: (
			{
				robot,
				game,
				title,
				emoji,
				html,
				tags,
				enforceQuota,
				clearOvernightSnapshot,
			}: {
				robot: RobotId;
				game: GameId | null;
				title: string;
				emoji: string;
				html: string;
				tags: readonly string[];
				enforceQuota: boolean;
				clearOvernightSnapshot?: boolean;
			},
			ctx: Ctx,
		) =>
			self.tx(async (tx) => {
				const rRow = await mustRobot(tx, robot);
				const updatedAt = await nextAt(tx, robot);
				const byteSize = Buffer.byteLength(html, "utf8");
				if (game === null) {
					const studioRow = await firstStudio(tx);
					const quotaNow = studioRow !== undefined ? await computeQuota(tx, studioRow.studio, robot) : undefined;
					if (enforceQuota && quotaNow !== undefined && !quotaNow.allowed) {
						throw invalid(
							"args",
							`Daily new-game limit reached (${quotaNow.used}/${quotaNow.effectiveLimit} today). Playing or upgrading existing games stays free.`,
						);
					}
					const existing = (
						await tx.page(
							games,
							query(Games)
								.where((r) => eq(r.robot, robot))
								.orderBy((r) => r.updatedAt, "desc"),
							100,
						)
					).items;
					// Fail-closed quota fallback when no Studio row exists yet.
					if (enforceQuota && studioRow === undefined) {
						const fallbackSettings = defaultStudioSettings();
						const limit = rRow.settings.dailyNewGamesLimit ?? fallbackSettings.defaultDailyNewGamesLimit;
						if (limit > 0) {
							const { dateKey } = studioClock(fallbackSettings.schedule.timezone);
							const todayCount = existing.filter(
								(row) =>
									studioClock(fallbackSettings.schedule.timezone, new Date(row.updatedAt)).dateKey === dateKey,
							).length;
							if (todayCount >= limit) {
								throw invalid(
									"args",
									`Daily new-game limit reached (${todayCount}/${limit} today). Playing or upgrading existing games stays free.`,
								);
							}
						}
					}
					const norm = html.trim();
					const normTitle = title.trim().toLowerCase();
					const sig = (s: string) => {
						const c = s.replace(/\s+/g, " ");
						return c.slice(Math.floor(c.length * 0.25), Math.floor(c.length * 0.75));
					};
					let normSig: string | undefined;
					const maxLenDelta = Math.max(2000, norm.length * 0.25);
					for (const row of existing) {
						if (row.title.trim().toLowerCase() === normTitle) {
							throw refused(
								`a game titled "${row.title}" already exists. Choose a fresh title or edit the existing game.`,
							);
						}
						if (row.html.trim() === norm) {
							throw refused(
								`duplicate HTML matches existing game "${row.title}". Write original HTML for the new game.`,
							);
						}
						if (norm.length > 4000 && Math.abs(row.html.length - norm.length) <= maxLenDelta) {
							normSig ??= sig(norm);
							if (sig(row.html) === normSig) {
								throw refused(
									`duplicate HTML matches existing game "${row.title}". Write original HTML for the new game.`,
								);
							}
						}
					}
					let made = crypto.randomUUID().replace(/-/g, "").slice(0, 12) as GameId;
					while ((await tx.get(games, { robot, game: made })) !== undefined) {
						made = crypto.randomUUID().replace(/-/g, "").slice(0, 12) as GameId;
					}
					tx.put(games, {
						robot,
						game: made,
						title,
						emoji,
						html,
						previous: "",
						hidden: false,
						size: byteSize,
						undo: false,
						updatedAt,
						errors: { lines: [] },
						tags: { items: [...tags] },
						autoImprove: false,
						lastRunAt: 0 as EpochMs,
						lastRunDateKey: "",
						lastRunOutcome: "idle",
						lastRunNote: "",
					});
					if (studioRow !== undefined && quotaNow !== undefined) {
						const nowMs = epochNow();
						const prev = await tx.get(dailyQuotas, {
							studio: studioRow.studio,
							robot,
							dateKey: quotaNow.dateKey,
						});
						const keys = prev ? stringList(prev.gameKeys) : [];
						if (!keys.includes(made)) keys.push(made);
						tx.put(dailyQuotas, {
							studio: studioRow.studio,
							robot,
							dateKey: quotaNow.dateKey,
							used: keys.length,
							bonus: prev?.bonus ?? 0,
							gameKeys: { items: keys },
							updatedAt: nowMs,
						});
						// Close the newest active surprise for this robot and expire any older stale ones.
						const recentSurprises = (
							await tx.page(
								surprises,
								query(Surprises)
									.where((r) => and(eq(r.studio, studioRow.studio), eq(r.robot, robot)))
									.orderBy((r) => r.createdAt, "desc"),
								15,
							)
						).items;
						const activeCutoff = Date.now() - ACTIVE_SURPRISE_WINDOW_MS;
						let closedNewest = false;
						for (const s of recentSurprises) {
							if (s.status !== "pending" && s.status !== "building") continue;
							if (!closedNewest && s.createdAt >= activeCutoff) {
								tx.update(
									surprises,
									{ studio: studioRow.studio, robot, surprise: s.surprise },
									{ status: "done" },
								);
								closedNewest = true;
							} else if (s.createdAt < activeCutoff) {
								tx.update(
									surprises,
									{ studio: studioRow.studio, robot, surprise: s.surprise },
									{ status: "dismissed" },
								);
							}
						}
						// Bounded retention on DailyQuotas
						const quotaPage = (
							await tx.page(
								dailyQuotas,
								query(DailyQuotas)
									.where((r) => eq(r.studio, studioRow.studio))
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
										.where((r) => and(eq(r.studio, studioRow.studio), lt(r.updatedAt, cutoff)))
										.orderBy((r) => r.updatedAt, "desc"),
									100,
								)
							).items;
							for (const old of stale) {
								tx.delete(dailyQuotas, { studio: studioRow.studio, robot: old.robot, dateKey: old.dateKey });
							}
						}
						// Auto-clear stale provider alert only if it belongs to this robot or is studio-wide
						const hRow = await tx.get(health, { studio: studioRow.studio });
						if (hRow === undefined || hRow.health.robot === null || hRow.health.robot === robot) {
							tx.put(health, { studio: studioRow.studio, health: HEALTHY_STUDIO });
						}
					}
					return made;
				}
				const row = await mustGame(tx, robot, game);
				let refreshedOvernightSnap = false;
				if (row.lastRunOutcome !== "dispatched") {
					const shouldClear =
						clearOvernightSnapshot !== false ||
						row.lastRunOutcome === "idle" ||
						row.lastRunOutcome === "succeeded";
					if (shouldClear) {
						tx.delete(upgradeSnapshots, { robot, game, slot: OVERNIGHT_SNAPSHOT_SLOT });
					} else {
						const snap = await tx.get(upgradeSnapshots, { robot, game, slot: OVERNIGHT_SNAPSHOT_SLOT });
						if (snap !== undefined) {
							tx.put(upgradeSnapshots, {
								robot,
								game,
								slot: OVERNIGHT_SNAPSHOT_SLOT,
								beforeHtml: snap.beforeHtml,
								afterHash: sha256Hex(html),
								createdAt: snap.createdAt,
							});
							refreshedOvernightSnap = true;
						}
					}
				}
				tx.update(
					games,
					{ robot, game },
					{
						title,
						emoji,
						html,
						previous: row.html,
						size: byteSize,
						undo: true,
						updatedAt,
						...(refreshedOvernightSnap ? { lastRunAt: updatedAt } : {}),
						errors: { lines: [] },
						...(tags.length > 0 ? { tags: { items: [...tags] } } : {}),
					},
				);
				return game;
			}, ctx),

		editGame: (
			{
				robot,
				game,
				oldText,
				newText,
				clearOvernightSnapshot,
			}: {
				robot: RobotId;
				game: GameId;
				oldText: string;
				newText: string;
				clearOvernightSnapshot?: boolean;
			},
			ctx: Ctx,
		) =>
			self.tx(async (tx) => {
				const row = await mustGame(tx, robot, game);
				const html = applyUniqueEdit(row.html, oldText, newText, game);
				const byteSize = Buffer.byteLength(html, "utf8");
				if (byteSize > GAME_MAX) {
					throw invalid("args", `Edited game exceeds maximum size (${Math.round(GAME_MAX / 1024)} KB).`);
				}
				const studioRow = await firstStudio(tx);
				const settings = studioRow?.settings ?? defaultStudioSettings();
				const rejected = validateGameHtmlOnServer(html, settings.maxHtmlKb, {
					strictSandboxGuard: settings.strictSandboxGuard,
					enforcePerformanceBudget: settings.enforcePerformanceBudget,
				});
				if (rejected !== null) throw invalid("args", rejected);
				const updatedAt = await nextAt(tx, robot);
				let refreshedOvernightSnap = false;
				if (row.lastRunOutcome !== "dispatched") {
					const shouldClear =
						clearOvernightSnapshot !== false ||
						row.lastRunOutcome === "idle" ||
						row.lastRunOutcome === "succeeded";
					if (shouldClear) {
						tx.delete(upgradeSnapshots, { robot, game, slot: OVERNIGHT_SNAPSHOT_SLOT });
					} else {
						const snap = await tx.get(upgradeSnapshots, { robot, game, slot: OVERNIGHT_SNAPSHOT_SLOT });
						if (snap !== undefined) {
							tx.put(upgradeSnapshots, {
								robot,
								game,
								slot: OVERNIGHT_SNAPSHOT_SLOT,
								beforeHtml: snap.beforeHtml,
								afterHash: sha256Hex(html),
								createdAt: snap.createdAt,
							});
							refreshedOvernightSnap = true;
						}
					}
				}
				tx.update(
					games,
					{ robot, game },
					{
						html,
						previous: row.html,
						size: byteSize,
						undo: true,
						updatedAt,
						...(refreshedOvernightSnap ? { lastRunAt: updatedAt } : {}),
						errors: { lines: [] },
					},
				);
				return byteSize;
			}, ctx),

		undoGame: ({ robot, game }: { robot: RobotId; game: GameId }, ctx: Ctx) =>
			self.tx(async (tx) => {
				const row = await mustGame(tx, robot, game);
				if (row.previous === "") throw refused(`game ${game} has no change to undo`);
				tx.update(
					games,
					{ robot, game },
					{
						html: row.previous,
						previous: "",
						size: Buffer.byteLength(row.previous, "utf8"),
						undo: false,
						updatedAt: await nextAt(tx, robot),
						errors: { lines: [] },
					},
				);
				if (row.lastRunOutcome !== "dispatched") {
					tx.delete(upgradeSnapshots, { robot, game, slot: OVERNIGHT_SNAPSHOT_SLOT });
				}
				return null;
			}, ctx),

		page: ({ robot, game }: { robot: RobotId; game: GameId }, ctx: Ctx) =>
			self.tx(async (tx) => {
				const row = await tx.get(games, { robot, game });
				return row === undefined
					? null
					: { title: row.title, emoji: row.emoji, html: row.html, hidden: row.hidden };
			}, ctx),

		renameGame: (
			{ robot, game, title, emoji }: { robot: RobotId; game: GameId; title: string; emoji: string | null },
			ctx: Ctx,
		) =>
			self.tx(async (tx) => {
				const row = await mustGame(tx, robot, game);
				tx.update(games, { robot, game }, { title, emoji: emoji ?? row.emoji });
				return null;
			}, ctx),

		hideGame: ({ robot, game, hidden }: { robot: RobotId; game: GameId; hidden: boolean }, ctx: Ctx) =>
			self.tx(async (tx) => {
				await mustGame(tx, robot, game);
				tx.update(games, { robot, game }, { hidden });
				if (hidden) {
					const owner = await tx.get(robots, { robot });
					if (owner?.showing === game) tx.update(robots, { robot }, { showing: "" });
				}
				return null;
			}, ctx),

		removeGame: ({ robot, game }: { robot: RobotId; game: GameId }, ctx: Ctx) =>
			self.tx(async (tx) => {
				await mustGame(tx, robot, game);
				tx.delete(games, { robot, game });
				tx.deleteWhere(upgrades, (r) => and(eq(r.robot, robot), eq(r.game, game)));
				tx.deleteWhere(upgradeSnapshots, (r) => and(eq(r.robot, robot), eq(r.game, game)));
				const owner = await tx.get(robots, { robot });
				if (owner?.showing === game) tx.update(robots, { robot }, { showing: "" });
				return null;
			}, ctx),

		addErrors: ({ robot, game, errors }: { robot: RobotId; game: GameId; errors: readonly string[] }, ctx: Ctx) =>
			self.tx(async (tx) => {
				const row = await tx.get(games, { robot, game });
				if (row === undefined) return null;
				const existingLines = Array.isArray(row.errors?.lines) ? row.errors.lines : [];
				const lines = [...existingLines, ...errors].slice(-ERRORS_MAX);
				tx.update(games, { robot, game }, { errors: { lines } });
				return null;
			}, ctx),

		errors: ({ robot, game }: { robot: RobotId; game: GameId }, ctx: Ctx) =>
			self.tx(async (tx) => {
				const errObj = (await mustGame(tx, robot, game)).errors;
				return Array.isArray(errObj?.lines) ? errObj.lines : [];
			}, ctx),

		clearErrors: ({ robot, game }: { robot: RobotId; game: GameId }, ctx: Ctx) =>
			self.tx(async (tx) => {
				if ((await tx.get(games, { robot, game })) !== undefined) {
					tx.update(games, { robot, game }, { errors: { lines: [] } });
				}
				return null;
			}, ctx),

		putSpeech: (
			{ speech, workspace, url, token }: { speech: string; workspace: WorkspaceId; url: string; token: string },
			ctx: Ctx,
		) =>
			self.tx(async (tx) => {
				tx.put(speeches, { speech, workspace, url, token });
				return null;
			}, ctx),

		setSpeech: ({ speech, url, token }: { speech: string; url: string | null; token: string | null }, ctx: Ctx) =>
			self.tx(async (tx) => {
				const row = await tx.get(speeches, { speech });
				if (row === undefined) throw refused(`no speech service ${speech}`);
				tx.update(speeches, { speech }, { url: url ?? row.url, token: token ?? row.token });
				return null;
			}, ctx),

		clearSpeech: ({ speech }: { speech: string }, ctx: Ctx) =>
			self.tx(async (tx) => {
				tx.delete(speeches, { speech });
				return null;
			}, ctx),
	};
}
