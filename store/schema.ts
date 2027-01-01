// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Marsmensch <928334+Marsmensch@users.noreply.github.com>
// Persistent Chord SQLite schema and contract (`ArcadeStore`) for Arcade GameLab (`arcade.gamelab`).
// IMPORTANT: Keep all original table names, versions, columns, keys, and indexes backwards-compatible so existing
// installations survive plugin upgrades with zero data migration.

import {
	arr,
	bool,
	EpochMs,
	int,
	json,
	method,
	nul,
	num,
	obj,
	opt,
	queries,
	str,
	union,
	WorkspaceId,
} from "@earendil-works/pi-roam/v1";
import { ModelChoiceOrNull } from "@earendil-works/pi-roam/v1/sessions";
import {
	type AuditGrade,
	type AuditId,
	AuditRow,
	ChildName,
	DailyQuotaRow,
	ErrorLine,
	GameId,
	GameRow,
	IdeaId,
	IdeaRow,
	IdeaStatus,
	LabSettings,
	Language,
	ModelRoutingConfig,
	OvernightOutcome,
	PipelineSettings,
	PreferenceRow,
	ProviderHealth,
	QuotaCheckResult,
	RobotId,
	RobotName,
	ScheduleConfig,
	SidecarConfig,
	SOURCES_MAX,
	SourceHost,
	SpokenRobotName,
	SttEngineChoice,
	StudioId,
	StudioSnapshot,
	SurpriseId,
	SurpriseRow,
	SurpriseStatus,
	ThemePreset,
	TtsPronunciationRule,
	TtsQualityPreset,
	UpgradeId,
	UpgradeRow,
	type UpgradeStatus,
	VoiceChoice,
	VoiceProfile,
	VoiceResponseSpeed,
} from "../contract.ts";
import { arcadePlugin } from "../plugin.ts";

const GameCol = str<GameId>();
const IdeaCol = str<IdeaId>();
const UpgradeCol = str<UpgradeId>();
const SurpriseCol = str<SurpriseId>();
const AuditCol = str<AuditId>();
const RobotCol = str<RobotId>();

export const MAX_FORGED_CACHE = 1000;

export const StoredRobot = obj({
	robot: RobotId,
	workspace: WorkspaceId,
	session: str(),
	showing: str(),
	settings: LabSettings,
	startModel: ModelChoiceOrNull,
});

export const StoredSpeech = obj({
	speech: str(),
	workspace: WorkspaceId,
	url: str(),
	token: str(),
});

export const StoredStudio = obj({
	studio: StudioId,
	settings: PipelineSettings,
	updatedAt: EpochMs,
});

export const StoredHealth = obj({
	studio: StudioId,
	health: ProviderHealth,
});

export const StoredVoiceProfile = obj({
	robot: RobotId,
	profile: VoiceProfile,
	updatedAt: EpochMs,
});

export const GameMetaRow = obj({
	robot: RobotId,
	game: GameId,
	title: str(),
	tags: arr(str()),
	autoImprove: bool(),
	lastRunDateKey: str(),
	lastRunOutcome: OvernightOutcome,
});

export const ErrorLines = obj({ lines: arr(ErrorLine) });
export const StringArr = obj({ items: arr(str()) });

export const ArcadeStore = arcadePlugin.local("store", {
	version: 1,
	params: {},
	members: {
		// Live queries
		robots: queries(StoredRobot, {
			one: obj({ robot: RobotId }),
			inWorkspace: obj({ workspace: WorkspaceId }),
			all: obj({}),
		}),
		games: queries(GameRow, {
			ofRobot: obj({ robot: RobotId }),
			before: obj({ robot: RobotId, before: EpochMs }),
		}),
		gameMeta: queries(GameMetaRow, {
			ofRobot: obj({ robot: RobotId }),
			armed: obj({}),
		}),
		speeches: queries(StoredSpeech, {
			one: obj({ speech: str() }),
			inWorkspace: obj({ workspace: WorkspaceId }),
			all: obj({}),
		}),
		studios: queries(StoredStudio, { one: obj({ studio: StudioId }) }),
		health: queries(StoredHealth, { one: obj({ studio: StudioId }) }),
		dailyQuotas: queries(DailyQuotaRow, { ofStudio: obj({ studio: StudioId }) }),
		ideas: queries(IdeaRow, { ofStudio: obj({ studio: StudioId }) }),
		upgrades: queries(UpgradeRow, { ofStudio: obj({ studio: StudioId }) }),
		surprises: queries(SurpriseRow, { ofStudio: obj({ studio: StudioId }) }),
		preferences: queries(PreferenceRow, { ofStudio: obj({ studio: StudioId }) }),
		audits: queries(AuditRow, { ofStudio: obj({ studio: StudioId }) }),
		voiceProfiles: queries(StoredVoiceProfile, { one: obj({ robot: RobotId }) }),

		// Robot & Game mutations
		putRobot: method(
			obj({ robot: RobotId, workspace: WorkspaceId, settings: LabSettings, startModel: ModelChoiceOrNull }),
		),
		setSession: method(obj({ robot: RobotId, session: str() })),
		setShowing: method(obj({ robot: RobotId, showing: str() })),
		setSettings: method(obj({ robot: RobotId, settings: LabSettings })),
		patchRobotSettings: method(
			obj({
				robot: RobotId,
				patch: obj({
					child: opt(ChildName),
					age: opt(int({ min: 0, max: 18 })),
					language: opt(Language),
					robot: opt(RobotName),
					spokenRobotName: opt(SpokenRobotName),
					theme: opt(ThemePreset),
					voice: opt(union([VoiceChoice, nul()])),
					listenPauseSec: opt(num({ min: 0.5, max: 4.0 })),
					dailyNewGamesLimit: opt(union([int({ min: 0, max: 50 }), nul()])),
					sources: opt(arr(SourceHost, { max: SOURCES_MAX })),
				}),
			}),
			LabSettings,
		),
		setVoiceProfile: method(obj({ robot: RobotId, profile: VoiceProfile })),
		patchVoiceProfile: method(
			obj({
				robot: RobotId,
				patch: obj({
					responseSpeed: opt(VoiceResponseSpeed),
					sttEngine: opt(SttEngineChoice),
					ttsQuality: opt(TtsQualityPreset),
					instantReactions: opt(bool()),
				}),
			}),
			VoiceProfile,
		),
		clearRobot: method(obj({ robot: RobotId })),
		saveGame: method(
			obj({
				robot: RobotId,
				game: union([GameId, nul()]),
				title: str(),
				emoji: str(),
				html: str(),
				tags: arr(str()),
				enforceQuota: bool(),
				clearOvernightSnapshot: opt(bool()),
			}),
			GameId,
		),
		editGame: method(
			obj({
				robot: RobotId,
				game: GameId,
				oldText: str(),
				newText: str(),
				clearOvernightSnapshot: opt(bool()),
			}),
			int(),
		),
		undoGame: method(obj({ robot: RobotId, game: GameId })),
		page: method(
			obj({ robot: RobotId, game: GameId }),
			union([obj({ title: str(), emoji: str(), html: str(), hidden: bool() }), nul()]),
		),
		renameGame: method(obj({ robot: RobotId, game: GameId, title: str(), emoji: union([str(), nul()]) })),
		hideGame: method(obj({ robot: RobotId, game: GameId, hidden: bool() })),
		removeGame: method(obj({ robot: RobotId, game: GameId })),
		addErrors: method(obj({ robot: RobotId, game: GameId, errors: arr(ErrorLine) })),
		errors: method(obj({ robot: RobotId, game: GameId }), arr(str())),
		clearErrors: method(obj({ robot: RobotId, game: GameId })),

		// Speech mutations
		putSpeech: method(obj({ speech: str(), workspace: WorkspaceId, url: str(), token: str() })),
		setSpeech: method(obj({ speech: str(), url: union([str(), nul()]), token: union([str(), nul()]) })),
		clearSpeech: method(obj({ speech: str() })),

		// Studio & learning mutations
		putStudio: method(obj({ studio: StudioId })),
		clearStudio: method(obj({ studio: StudioId })),
		updateStudioSettings: method(obj({ studio: StudioId, settings: PipelineSettings }), PipelineSettings),
		patchStudioSettings: method(
			obj({
				studio: StudioId,
				patch: obj({
					defaultDailyNewGamesLimit: opt(int({ min: 0, max: 50 })),
					strictSandboxGuard: opt(bool()),
					enforcePerformanceBudget: opt(bool()),
					oneQuestionRule: opt(bool()),
					autoPolishChecklist: opt(bool()),
					strictPrivacyFilter: opt(bool()),
					includeDownloadButton: opt(bool()),
					maxHtmlKb: opt(int({ min: 32, max: 512 })),
					privacyBlocklist: opt(arr(str({ min: 1, max: 64 }), { max: 100 })),
					schedule: opt(ScheduleConfig),
					modelRouting: opt(ModelRoutingConfig),
					sidecars: opt(SidecarConfig),
					ttsDictionary: opt(arr(TtsPronunciationRule, { max: 100 })),
				}),
			}),
			PipelineSettings,
		),
		snapshot: method(obj({ studio: StudioId }), StudioSnapshot),
		allChildNames: method(obj({}), arr(str())),
		checkDailyQuota: method(obj({ studio: StudioId, robot: RobotId }), QuotaCheckResult),
		grantBonusGames: method(obj({ studio: StudioId, robot: RobotId, delta: int() }), QuotaCheckResult),
		reportProviderError: method(
			obj({ studio: StudioId, robot: union([RobotId, nul()]), detail: str() }),
			ProviderHealth,
		),
		clearHealthAlert: method(obj({ studio: StudioId }), ProviderHealth),
		triggerSurprise: method(obj({ studio: StudioId, robot: RobotId, twist: str() }), SurpriseRow),
		setSurpriseStatus: method(
			obj({ studio: StudioId, robot: RobotId, surprise: SurpriseId, status: SurpriseStatus }),
			SurpriseRow,
		),
		setAutoImprove: method(obj({ robot: RobotId, game: GameId, enabled: bool(), tags: arr(str()) }), GameRow),
		recordOvernightRun: method(
			obj({
				robot: RobotId,
				game: GameId,
				dateKey: str(),
				outcome: OvernightOutcome,
				note: str(),
				disarm: bool(),
				onlyIfDispatched: opt(bool()),
				restoreSnapshot: opt(bool()),
				keepSnapshot: opt(bool()),
			}),
			bool(),
		),
		staleOvernightRuns: method(
			obj({ maxAgeMs: int() }),
			arr(obj({ robot: RobotId, game: GameId, dateKey: str(), lastRunAt: EpochMs })),
		),
		claimOvernightRun: method(
			obj({ studio: StudioId, robot: RobotId, game: GameId, windowKey: str() }),
			obj({ claimed: bool(), reason: str(), beforeHtml: str() }),
		),
		restoreOvernightSnapshot: method(obj({ robot: RobotId, game: GameId }), bool()),
		armedGamesForOvernight: method(
			obj({ dateKey: str() }),
			arr(
				obj({
					robot: RobotId,
					workspace: WorkspaceId,
					session: str(),
					child: str(),
					age: int(),
					language: str(),
					game: GameId,
					title: str(),
					tags: arr(str()),
				}),
			),
		),
		proposeUpgrade: method(
			obj({
				studio: StudioId,
				robot: RobotId,
				game: GameId,
				gameTitle: str(),
				featureTitle: str(),
				featureSummary: str(),
				featureTags: arr(str()),
			}),
			UpgradeRow,
		),
		decideUpgrade: method(obj({ studio: StudioId, robot: RobotId, upgrade: UpgradeId, keep: bool() }), UpgradeRow),
		recordPreference: method(obj({ studio: StudioId, robot: RobotId, tag: str(), delta: int() }), PreferenceRow),
		addIdea: method(
			obj({ studio: StudioId, robot: RobotId, title: str(), emoji: str(), tags: arr(str()), notes: str() }),
			IdeaRow,
		),
		updateIdea: method(
			obj({
				studio: StudioId,
				robot: RobotId,
				idea: IdeaId,
				status: union([IdeaStatus, nul()]),
				notes: union([str(), nul()]),
				tags: union([arr(str()), nul()]),
			}),
			IdeaRow,
		),
		starIdea: method(obj({ studio: StudioId, robot: RobotId, idea: IdeaId }), IdeaRow),
		removeIdea: method(obj({ studio: StudioId, robot: RobotId, idea: IdeaId })),
		recordAudit: method(
			obj({ studio: StudioId, robot: RobotId, gameTitle: str(), html: str(), extraBlocklist: arr(str()) }),
			AuditRow,
		),

		// Built-in Zero-Sidecar Pixel Forge PNG blob cache (bounded FIFO eviction at MAX_FORGED_CACHE entries)
		getForgedPng: method(obj({ hash: str() }), union([str(), nul()])),
		putForgedPng: method(obj({ hash: str(), pngB64: str() })),
	},
});

// ============================================================================
// SQLITE TABLES (14 tables — all existing tables frozen for zero-migration compatibility)
// ============================================================================

export const Robots = arcadePlugin.table("robots", {
	version: 1,
	columns: {
		robot: RobotCol,
		workspace: WorkspaceId,
		session: str(),
		showing: str(),
		settings: json(LabSettings, { version: 1 }),
		startModel: json(ModelChoiceOrNull, { version: 1 }),
	},
	key: ["robot"],
	indexes: { by_workspace: ["workspace"] },
});

export const Games = arcadePlugin.table("games", {
	version: 1,
	columns: {
		robot: RobotCol,
		game: GameCol,
		title: str(),
		emoji: str(),
		html: str(),
		previous: str(),
		hidden: bool(),
		size: int(),
		undo: bool(),
		updatedAt: EpochMs,
		errors: json(ErrorLines, { version: 1 }),
		tags: json(StringArr, { version: 1 }),
		autoImprove: bool(),
		lastRunAt: EpochMs,
		lastRunDateKey: str(),
		lastRunOutcome: str<OvernightOutcome>(),
		lastRunNote: str(),
	},
	key: ["robot", "game"],
	indexes: { by_time: ["robot", "updatedAt"] },
});

export const Speeches = arcadePlugin.table("speeches", {
	version: 1,
	columns: { speech: str(), workspace: WorkspaceId, url: str(), token: str() },
	key: ["speech"],
	indexes: { by_workspace: ["workspace"] },
});

export const Studios = arcadePlugin.table("studios", {
	version: 1,
	columns: {
		studio: str<StudioId>(),
		settings: json(PipelineSettings, { version: 1 }),
		updatedAt: EpochMs,
	},
	key: ["studio"],
});

export const Health = arcadePlugin.table("health", {
	version: 1,
	columns: {
		studio: str<StudioId>(),
		health: json(ProviderHealth, { version: 1 }),
	},
	key: ["studio"],
});

export const DailyQuotas = arcadePlugin.table("daily-quotas", {
	version: 1,
	columns: {
		studio: str<StudioId>(),
		robot: RobotCol,
		dateKey: str(),
		used: int(),
		bonus: int(),
		gameKeys: json(StringArr, { version: 1 }),
		updatedAt: EpochMs,
	},
	key: ["studio", "robot", "dateKey"],
	indexes: { by_studio: ["studio", "updatedAt"] },
});

export const Ideas = arcadePlugin.table("ideas", {
	version: 1,
	columns: {
		studio: str<StudioId>(),
		robot: RobotCol,
		idea: IdeaCol,
		title: str(),
		emoji: str(),
		tags: json(StringArr, { version: 1 }),
		notes: str(),
		status: str<IdeaStatus>(),
		stars: int(),
		createdAt: EpochMs,
		updatedAt: EpochMs,
	},
	key: ["studio", "robot", "idea"],
	indexes: { by_studio: ["studio", "updatedAt"] },
});

export const Upgrades = arcadePlugin.table("upgrades", {
	version: 1,
	columns: {
		studio: str<StudioId>(),
		robot: RobotCol,
		upgrade: UpgradeCol,
		game: GameCol,
		gameTitle: str(),
		featureTitle: str(),
		featureSummary: str(),
		featureTags: json(StringArr, { version: 1 }),
		status: str<UpgradeStatus>(),
		createdAt: EpochMs,
		decidedAt: EpochMs,
	},
	key: ["studio", "robot", "upgrade"],
	indexes: { by_studio: ["studio", "createdAt"] },
});

export const Surprises = arcadePlugin.table("surprises", {
	version: 1,
	columns: {
		studio: str<StudioId>(),
		robot: RobotCol,
		surprise: SurpriseCol,
		twist: str(),
		brief: str(),
		status: str<SurpriseStatus>(),
		createdAt: EpochMs,
	},
	key: ["studio", "robot", "surprise"],
	indexes: { by_studio: ["studio", "createdAt"] },
});

export const Preferences = arcadePlugin.table("preferences", {
	version: 1,
	columns: {
		studio: str<StudioId>(),
		robot: RobotCol,
		tag: str(),
		affinity: int(),
		keeps: int(),
		reverts: int(),
		updatedAt: EpochMs,
	},
	key: ["studio", "robot", "tag"],
	indexes: { by_studio: ["studio", "updatedAt"] },
});

export const Audits = arcadePlugin.table("audits", {
	version: 1,
	columns: {
		studio: str<StudioId>(),
		robot: RobotCol,
		audit: AuditCol,
		gameTitle: str(),
		grade: str<AuditGrade>(),
		score: int(),
		findings: json(StringArr, { version: 1 }),
		sizeKb: int(),
		auditedAt: EpochMs,
	},
	key: ["studio", "robot", "audit"],
	indexes: { by_studio: ["studio", "auditedAt"] },
});

export const ForgedAssets = arcadePlugin.table("forged-assets", {
	version: 1,
	columns: {
		hash: str(),
		pngB64: str(),
		createdAt: EpochMs,
	},
	key: ["hash"],
	indexes: { by_time: ["createdAt"] },
});

export const UpgradeSnapshots = arcadePlugin.table("upgrade-snapshots", {
	version: 1,
	columns: {
		robot: RobotCol,
		game: GameCol,
		slot: str(),
		beforeHtml: str(),
		afterHash: str(),
		createdAt: EpochMs,
	},
	key: ["robot", "game", "slot"],
	indexes: { by_time: ["createdAt"] },
});

export const VoiceProfiles = arcadePlugin.table("voice-profiles", {
	version: 1,
	columns: {
		robot: RobotCol,
		profile: json(VoiceProfile, { version: 1 }),
		updatedAt: EpochMs,
	},
	key: ["robot"],
});
