// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Marsmensch <928334+Marsmensch@users.noreply.github.com>
// Shared row mappers, transaction helpers, privacy-name collector, and live query definitions for `ArcadeStore`.

import { createHash } from "node:crypto";
import {
	and,
	type EpochMs,
	epochNow,
	epochPlus,
	eq,
	invalid,
	lt,
	NO_TIME,
	type PiRoamPrincipal,
	type StoreSelf as PiStoreSelf,
	query,
	type Tx,
	type WorkspaceId,
} from "@earendil-works/pi-roam/v1";
import { sanitizePromptText, studioClock } from "../audit.ts";
import {
	type AuditRow,
	type DailyQuotaRow,
	defaultStudioSettings,
	type GameId,
	type GameRow,
	type IdeaRow,
	type LabSettings,
	type OvernightOutcome,
	type PipelineSettings,
	type PreferenceRow,
	type QuotaCheckResult,
	type RobotId,
	type StudioId,
	type SurpriseRow,
	type UpgradeRow,
} from "../contract.ts";
import {
	Audits,
	DailyQuotas,
	ForgedAssets,
	Games,
	Health,
	Ideas,
	Preferences,
	Robots,
	Speeches,
	Studios,
	Surprises,
	UpgradeSnapshots,
	Upgrades,
	VoiceProfiles,
} from "./schema.ts";

export function sha256Hex(text: string): string {
	return createHash("sha256").update(text, "utf8").digest("hex");
}

export type StoreSelf = PiStoreSelf<PiRoamPrincipal>;

export type StoreTables = ReturnType<typeof openStoreTables>;
export type StoreHelpers = ReturnType<typeof buildStoreHelpers>;

export function refused(text: string) {
	return invalid("args", `arcade.gamelab: ${text}`);
}

export function openStoreTables(self: StoreSelf) {
	return {
		robots: self.table(Robots),
		games: self.table(Games),
		speeches: self.table(Speeches),
		studios: self.table(Studios),
		health: self.table(Health),
		dailyQuotas: self.table(DailyQuotas),
		ideas: self.table(Ideas),
		upgrades: self.table(Upgrades),
		surprises: self.table(Surprises),
		preferences: self.table(Preferences),
		audits: self.table(Audits),
		forgedAssets: self.table(ForgedAssets),
		upgradeSnapshots: self.table(UpgradeSnapshots),
		voiceProfiles: self.table(VoiceProfiles),
	};
}

/** Applies a unique exact substring replacement or throws a clear `invalid("args", ...)` error. */
export function applyUniqueEdit(html: string, oldText: string, newText: string, game: GameId): string {
	const at = html.indexOf(oldText);
	if (at < 0) throw refused(`oldText isn't in game ${game}: read it again (readGame) and copy it exactly`);
	if (html.indexOf(oldText, at + 1) >= 0) {
		throw refused(`oldText is in game ${game} more than once: provide more surrounding context`);
	}
	return html.slice(0, at) + newText + html.slice(at + oldText.length);
}

/** Collects deduplicated personal child & robot names with safe minimum-length guards to avoid false positives. */
export function collectPrivacyNames(rows: readonly { readonly settings: LabSettings }[]): string[] {
	const names: string[] = [];
	for (const r of rows) {
		if (r.settings.child.trim().length >= 2) names.push(r.settings.child.trim());
		if (r.settings.robot.trim().length >= 3) names.push(r.settings.robot.trim());
		if (r.settings.spokenRobotName.trim().length >= 3) names.push(r.settings.spokenRobotName.trim());
	}
	return [...new Set(names)];
}

/** Safely extracts a string list from `{ items: string[] }`, legacy raw `string[]`, or missing/null values. */
export function stringList(raw: unknown): string[] {
	if (Array.isArray(raw)) return raw.filter((x): x is string => typeof x === "string");
	if (raw && typeof raw === "object" && Array.isArray((raw as { items?: unknown }).items)) {
		return (raw as { items: unknown[] }).items.filter((x): x is string => typeof x === "string");
	}
	return [];
}

export function toGameRow(r: {
	game: GameId;
	title: string;
	emoji: string;
	hidden: boolean;
	size: number;
	undo: boolean;
	updatedAt: EpochMs;
	tags: { items: string[] } | readonly string[] | null | undefined;
	autoImprove: boolean;
	lastRunAt: EpochMs;
	lastRunDateKey: string;
	lastRunOutcome: OvernightOutcome;
	lastRunNote: string;
}): GameRow {
	return {
		game: r.game,
		title: r.title,
		emoji: r.emoji,
		hidden: r.hidden,
		size: r.size,
		undo: r.undo,
		updatedAt: r.updatedAt,
		tags: stringList(r.tags),
		autoImprove: r.autoImprove,
		lastRunAt: r.lastRunAt,
		lastRunDateKey: r.lastRunDateKey,
		lastRunOutcome: r.lastRunOutcome,
		lastRunNote: r.lastRunNote,
	};
}

export function toQuotaRow(r: {
	robot: RobotId;
	dateKey: string;
	used: number;
	bonus: number;
	gameKeys: { items: string[] } | readonly string[] | null | undefined;
	updatedAt: EpochMs;
}): DailyQuotaRow {
	return {
		robot: r.robot,
		dateKey: r.dateKey,
		used: r.used,
		bonus: r.bonus,
		gameKeys: stringList(r.gameKeys),
		updatedAt: r.updatedAt,
	};
}

export function toIdeaRow(r: {
	idea: IdeaRow["idea"];
	robot: RobotId;
	title: string;
	emoji: string;
	tags: { items: string[] } | readonly string[] | null | undefined;
	notes: string;
	status: IdeaRow["status"];
	stars: number;
	createdAt: EpochMs;
	updatedAt: EpochMs;
}): IdeaRow {
	return {
		idea: r.idea,
		robot: r.robot,
		title: r.title,
		emoji: r.emoji,
		tags: stringList(r.tags),
		notes: r.notes,
		status: r.status,
		stars: r.stars,
		createdAt: r.createdAt,
		updatedAt: r.updatedAt,
	};
}

export function toUpgradeRow(r: {
	upgrade: UpgradeRow["upgrade"];
	robot: RobotId;
	game: GameId;
	gameTitle: string;
	featureTitle: string;
	featureSummary: string;
	featureTags: { items: string[] } | readonly string[] | null | undefined;
	status: UpgradeRow["status"];
	createdAt: EpochMs;
	decidedAt: EpochMs;
}): UpgradeRow {
	return {
		upgrade: r.upgrade,
		robot: r.robot,
		game: r.game,
		gameTitle: r.gameTitle,
		featureTitle: r.featureTitle,
		featureSummary: r.featureSummary,
		featureTags: stringList(r.featureTags),
		status: r.status,
		createdAt: r.createdAt,
		decidedAt: r.decidedAt,
	};
}

export function toSurpriseRow(r: {
	surprise: SurpriseRow["surprise"];
	robot: RobotId;
	twist: string;
	brief: string;
	status: SurpriseRow["status"];
	createdAt: EpochMs;
}): SurpriseRow {
	return {
		surprise: r.surprise,
		robot: r.robot,
		twist: r.twist,
		brief: r.brief,
		status: r.status,
		createdAt: r.createdAt,
	};
}

export function toPreferenceRow(r: {
	robot: RobotId;
	tag: string;
	affinity: number;
	keeps: number;
	reverts: number;
	updatedAt: EpochMs;
}): PreferenceRow {
	return {
		robot: r.robot,
		tag: r.tag,
		affinity: r.affinity,
		keeps: r.keeps,
		reverts: r.reverts,
		updatedAt: r.updatedAt,
	};
}

export function toAuditRow(r: {
	audit: AuditRow["audit"];
	robot: RobotId;
	gameTitle: string;
	grade: AuditRow["grade"];
	score: number;
	findings: { items: string[] } | readonly string[] | null | undefined;
	sizeKb: number;
	auditedAt: EpochMs;
}): AuditRow {
	return {
		audit: r.audit,
		robot: r.robot,
		gameTitle: r.gameTitle,
		grade: r.grade,
		score: r.score,
		findings: stringList(r.findings),
		sizeKb: r.sizeKb,
		auditedAt: r.auditedAt,
	};
}

export function buildStoreHelpers(tables: StoreTables) {
	const { robots, games, studios, dailyQuotas, preferences } = tables;

	const nextAt = async (tx: Tx, robot: RobotId): Promise<EpochMs> => {
		const last = query(Games)
			.where((row) => eq(row.robot, robot))
			.orderBy((row) => row.updatedAt, "desc");
		const [newest] = (await tx.page(games, last, 1)).items;
		const after = epochPlus(newest?.updatedAt ?? NO_TIME, 1);
		const now = epochNow();
		return now > after ? now : after;
	};

	const mustRobot = async (tx: Tx, robot: RobotId) => {
		const row = await tx.get(robots, { robot });
		if (row === undefined) throw refused(`no robot ${robot}`);
		return row;
	};

	const mustGame = async (tx: Tx, robot: RobotId, game: GameId) => {
		const row = await tx.get(games, { robot, game });
		if (row === undefined) throw refused(`no game ${game}`);
		return row;
	};

	const firstStudio = async (tx: Tx) => {
		const [row] = (
			await tx.page(
				studios,
				query(Studios).orderBy((r) => r.studio, "asc"),
				1,
			)
		).items;
		return row;
	};

	const studioSettingsOf = async (tx: Tx, studio: StudioId): Promise<PipelineSettings> => {
		const row = await tx.get(studios, { studio });
		return row?.settings ?? defaultStudioSettings();
	};

	const computeQuota = async (tx: Tx, studio: StudioId, robot: RobotId): Promise<QuotaCheckResult> => {
		const settings = await studioSettingsOf(tx, studio);
		const rRow = await tx.get(robots, { robot });
		const limit = rRow?.settings.dailyNewGamesLimit ?? settings.defaultDailyNewGamesLimit;
		const { dateKey } = studioClock(settings.schedule.timezone);
		const qRow = await tx.get(dailyQuotas, { studio, robot, dateKey });
		const used = qRow?.used ?? 0;
		const bonus = qRow?.bonus ?? 0;
		if (limit === 0) {
			return {
				robot,
				dateKey,
				used,
				limit: 0,
				bonus,
				effectiveLimit: 0,
				remaining: 999,
				unlimited: true,
				allowed: true,
			};
		}
		const effectiveLimit = Math.max(0, limit + bonus);
		const remaining = Math.max(0, effectiveLimit - used);
		return {
			robot,
			dateKey,
			used,
			limit,
			bonus,
			effectiveLimit,
			remaining,
			unlimited: false,
			allowed: remaining > 0,
		};
	};

	const bumpPreference = async (
		tx: Tx,
		studio: StudioId,
		robot: RobotId,
		rawTag: string,
		delta: number,
		keepDelta = 0,
		revertDelta = 0,
	): Promise<PreferenceRow> => {
		const tag = sanitizePromptText(rawTag, 32).toLowerCase();
		if (!tag) throw refused("preference tag cannot be empty");
		const now = epochNow();
		const existing = await tx.get(preferences, { studio, robot, tag });
		const next: PreferenceRow = {
			robot,
			tag,
			affinity: Math.max(-20, Math.min(20, (existing?.affinity ?? 0) + delta)),
			keeps: (existing?.keeps ?? 0) + keepDelta,
			reverts: (existing?.reverts ?? 0) + revertDelta,
			updatedAt: now,
		};
		tx.put(preferences, { studio, ...next });
		return next;
	};

	return { nextAt, mustRobot, mustGame, firstStudio, studioSettingsOf, computeQuota, bumpPreference };
}

export function buildStoreQueries(self: StoreSelf, tables: StoreTables) {
	const { robots, games, speeches, studios, health, dailyQuotas, ideas, upgrades, surprises, preferences, audits } =
		tables;
	return {
		robots: self.queries(
			robots,
			{
				map: ({ robot, workspace, session, showing, settings, startModel }) => ({
					robot,
					workspace,
					session,
					showing,
					settings,
					startModel,
				}),
				reads: ["robot", "workspace", "session", "showing", "settings", "startModel"],
			},
			{
				one: ({ robot }: { robot: RobotId }) => query(Robots).where((r) => eq(r.robot, robot)),
				inWorkspace: ({ workspace }: { workspace: WorkspaceId }) =>
					query(Robots).where((r) => eq(r.workspace, workspace)),
				all: (_args: Record<string, never>) => query(Robots),
			},
		),
		games: self.queries(
			games,
			{
				map: toGameRow,
				reads: [
					"game",
					"title",
					"emoji",
					"hidden",
					"size",
					"undo",
					"updatedAt",
					"tags",
					"autoImprove",
					"lastRunAt",
					"lastRunDateKey",
					"lastRunOutcome",
					"lastRunNote",
				],
			},
			{
				ofRobot: ({ robot }: { robot: RobotId }) =>
					query(Games)
						.where((r) => eq(r.robot, robot))
						.orderBy((r) => r.updatedAt, "desc"),
				before: ({ robot, before }: { robot: RobotId; before: EpochMs }) =>
					query(Games)
						.where((r) => and(eq(r.robot, robot), lt(r.updatedAt, before)))
						.orderBy((r) => r.updatedAt, "desc"),
			},
		),
		gameMeta: self.queries(
			games,
			{
				map: (r) => ({
					robot: r.robot,
					game: r.game,
					title: r.title,
					tags: stringList(r.tags),
					autoImprove: r.autoImprove,
					lastRunDateKey: r.lastRunDateKey,
					lastRunOutcome: r.lastRunOutcome,
				}),
				reads: ["robot", "game", "title", "tags", "autoImprove", "lastRunDateKey", "lastRunOutcome"],
			},
			{
				ofRobot: ({ robot }: { robot: RobotId }) =>
					query(Games)
						.where((r) => eq(r.robot, robot))
						.orderBy((r) => r.updatedAt, "desc"),
				armed: (_args: Record<string, never>) => query(Games).where((r) => eq(r.autoImprove, true)),
			},
		),
		speeches: self.queries(
			speeches,
			{
				map: ({ speech, workspace, url, token }) => ({ speech, workspace, url, token }),
				reads: ["speech", "workspace", "url", "token"],
			},
			{
				one: ({ speech }: { speech: string }) => query(Speeches).where((r) => eq(r.speech, speech)),
				inWorkspace: ({ workspace }: { workspace: WorkspaceId }) =>
					query(Speeches).where((r) => eq(r.workspace, workspace)),
				all: (_args: Record<string, never>) => query(Speeches),
			},
		),
		studios: self.queries(
			studios,
			{
				map: ({ studio, settings, updatedAt }) => ({ studio, settings, updatedAt }),
				reads: ["studio", "settings", "updatedAt"],
			},
			{ one: ({ studio }: { studio: StudioId }) => query(Studios).where((r) => eq(r.studio, studio)) },
		),
		health: self.queries(
			health,
			{
				map: ({ studio, health: h }) => ({ studio, health: h }),
				reads: ["studio", "health"],
			},
			{ one: ({ studio }: { studio: StudioId }) => query(Health).where((r) => eq(r.studio, studio)) },
		),
		dailyQuotas: self.queries(
			dailyQuotas,
			{
				map: toQuotaRow,
				reads: ["robot", "dateKey", "used", "bonus", "gameKeys", "updatedAt"],
			},
			{
				ofStudio: ({ studio }: { studio: StudioId }) =>
					query(DailyQuotas)
						.where((r) => eq(r.studio, studio))
						.orderBy((r) => r.updatedAt, "desc"),
			},
		),
		ideas: self.queries(
			ideas,
			{
				map: toIdeaRow,
				reads: ["idea", "robot", "title", "emoji", "tags", "notes", "status", "stars", "createdAt", "updatedAt"],
			},
			{
				ofStudio: ({ studio }: { studio: StudioId }) =>
					query(Ideas)
						.where((r) => eq(r.studio, studio))
						.orderBy((r) => r.updatedAt, "desc"),
			},
		),
		upgrades: self.queries(
			upgrades,
			{
				map: toUpgradeRow,
				reads: [
					"upgrade",
					"robot",
					"game",
					"gameTitle",
					"featureTitle",
					"featureSummary",
					"featureTags",
					"status",
					"createdAt",
					"decidedAt",
				],
			},
			{
				ofStudio: ({ studio }: { studio: StudioId }) =>
					query(Upgrades)
						.where((r) => eq(r.studio, studio))
						.orderBy((r) => r.createdAt, "desc"),
			},
		),
		surprises: self.queries(
			surprises,
			{
				map: toSurpriseRow,
				reads: ["surprise", "robot", "twist", "brief", "status", "createdAt"],
			},
			{
				ofStudio: ({ studio }: { studio: StudioId }) =>
					query(Surprises)
						.where((r) => eq(r.studio, studio))
						.orderBy((r) => r.createdAt, "desc"),
			},
		),
		preferences: self.queries(
			preferences,
			{
				map: toPreferenceRow,
				reads: ["robot", "tag", "affinity", "keeps", "reverts", "updatedAt"],
			},
			{
				ofStudio: ({ studio }: { studio: StudioId }) =>
					query(Preferences)
						.where((r) => eq(r.studio, studio))
						.orderBy((r) => r.updatedAt, "desc"),
			},
		),
		audits: self.queries(
			audits,
			{
				map: toAuditRow,
				reads: ["audit", "robot", "gameTitle", "grade", "score", "findings", "sizeKb", "auditedAt"],
			},
			{
				ofStudio: ({ studio }: { studio: StudioId }) =>
					query(Audits)
						.where((r) => eq(r.studio, studio))
						.orderBy((r) => r.auditedAt, "desc"),
			},
		),
		voiceProfiles: self.queries(
			tables.voiceProfiles,
			{
				map: ({ robot, profile, updatedAt }) => ({ robot, profile, updatedAt }),
				reads: ["robot", "profile", "updatedAt"],
			},
			{
				one: ({ robot }: { robot: RobotId }) => query(VoiceProfiles).where((r) => eq(r.robot, robot)),
			},
		),
	};
}
