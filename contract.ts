// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Marsmensch <928334+Marsmensch@users.noreply.github.com>
// Unified public contracts of Arcade GameLab (`arcade.gamelab`):
// - `Lab` workspace kind (creates Robot + optional Speech service + Robot rules + Agent session)
// - `RobotKind` (per-lab settings, games, overnight Auto-Improve flags, live speechReady, optional asset catalog)
// - `SpeechKind` & `SpeechAttempts` (optional real-time voice service; empty URL = zero-sidecar typing mode)
// - `StudioKind` (auto-seeded Pi-level control plane for 1..N labs: daily quotas, preferences, Surprise Me!,
//   overnight Auto-Improve, built-in Pixel Forge WASM, privacy blocklist, schedules, model routing, and audits)
// - `LabApp` & `StudioView`

import {
	admin,
	arr,
	type Brand,
	bool,
	EpochMs,
	editor,
	type IdOf,
	int,
	listOf,
	method,
	nul,
	num,
	obj,
	oneOf,
	opt,
	participant,
	Server,
	SessionId,
	type Static,
	str,
	union,
	viewer,
	WorkspaceId,
} from "@earendil-works/pi-roam/v1";
import { ModelChoiceOrNull } from "@earendil-works/pi-roam/v1/sessions";
import { arcadePlugin, messages } from "./plugin.ts";

// ============================================================================
// HTTP PATHS, RELAY MESSAGE KEY & LIMITS
// ============================================================================

export const GAME_PATH = `/x/${arcadePlugin.name}/game`;
export const SAMPLE_PATH = `/x/${arcadePlugin.name}/sample`;
export const ROOM_PATH = `/x/${arcadePlugin.name}/voice/room`;
export const FORGE_PATH = `/x/${arcadePlugin.name}/forge`;
export const MANIFEST_PATH = `/x/${arcadePlugin.name}/manifest`;

/** Message channel marker posted from sandboxed game iframes to `GameFrame`. */
export const GAME_MESSAGE = "arcade-gamelab";

/** Maximum game page size in bytes (512 KB). */
export const GAME_MAX = 512 * 1024;
/** Maximum runtime error lines stored per game. */
export const ERRORS_MAX = 20;
/** Maximum allowed external CDN hosts per lab. */
export const SOURCES_MAX = 50;
/** Default speech URL is empty so fresh installs work cleanly out-of-the-box with zero sidecars. */
export const DEFAULT_SPEECH_URL = "";
/** Safe public CDN sources allowed when no private asset catalog is configured. */
export const DEFAULT_SOURCES: readonly string[] = [
	"cdn.jsdelivr.net",
	"unpkg.com",
	"cdnjs.cloudflare.com",
	"fonts.googleapis.com",
	"fonts.gstatic.com",
];

// ============================================================================
// IDS & SHARED ENUMS
// ============================================================================

export type GameId = Brand<string, "arcade.gamelab.game">;
export const GameId = str<GameId>({ min: 1, max: 64, pattern: "^[A-Za-z0-9_-]+$" });

export type IdeaId = Brand<string, "arcade.gamelab.idea">;
export const IdeaId = str<IdeaId>({ min: 1, max: 64 });

export type UpgradeId = Brand<string, "arcade.gamelab.upgrade">;
export const UpgradeId = str<UpgradeId>({ min: 1, max: 64 });

export type SurpriseId = Brand<string, "arcade.gamelab.surprise">;
export const SurpriseId = str<SurpriseId>({ min: 1, max: 64 });

export type AuditId = Brand<string, "arcade.gamelab.audit">;
export const AuditId = str<AuditId>({ min: 1, max: 64 });

const NO_CTRL_NONEMPTY = "^[^\\u0000-\\u001f\\u007f]+$";
const NO_CTRL = "^[^\\u0000-\\u001f\\u007f]*$";

export const Language = str({ min: 2, max: 8, pattern: "^[a-z]{2}(-[A-Za-z]{2,4})?$" });
export const ChildName = str({ min: 1, max: 60, pattern: NO_CTRL_NONEMPTY });
export const RobotName = str({ min: 1, max: 40, pattern: NO_CTRL_NONEMPTY });
export const SpokenRobotName = str({ max: 60, pattern: NO_CTRL });
export const Title = str({ min: 1, max: 80 });
export const Emoji = str({ min: 1, max: 16 });
export const SourceHost = str({
	min: 1,
	max: 253,
	pattern: "^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$",
});
export const SpeechUrl = str({ max: 500, pattern: "^(|https?://[^\\s/]+(/\\S*)?)$" });
export const SpeechToken = str({ min: 1, max: 1000 });
export const ErrorLine = str({ max: 2000 });

export const ThemePreset = oneOf("auto", "cyber", "celestial", "classic", "forest", "ocean");
export type ThemePreset = Static<typeof ThemePreset>;

export const AgeBand = oneOf("young", "tween", "teen");
export type AgeBand = Static<typeof AgeBand>;

/** Derives age-tailored UX tier cleanly with zero gaps (age 1..9 -> young, 10..12 -> tween, 13+ or 0 -> teen). */
export function ageBandOf(age: number): AgeBand {
	if (age > 0 && age <= 9) return "young";
	if (age >= 10 && age <= 12) return "tween";
	return "teen";
}

export const OvernightOutcome = oneOf(
	"idle",
	"dispatched",
	"succeeded",
	"failed_credits",
	"failed_rate_limit",
	"failed_error",
	"skipped_pending",
);
export type OvernightOutcome = Static<typeof OvernightOutcome>;

export const ProviderAlertCode = oneOf("none", "credits_depleted", "rate_limited", "provider_outage", "unknown_error");
export type ProviderAlertCode = Static<typeof ProviderAlertCode>;

export const IdeaStatus = oneOf("idea", "building", "playable", "exported");
export type IdeaStatus = Static<typeof IdeaStatus>;

export const UpgradeStatus = oneOf("pending", "kept", "reverted");
export type UpgradeStatus = Static<typeof UpgradeStatus>;

export const SurpriseStatus = oneOf("pending", "building", "done", "dismissed");
export type SurpriseStatus = Static<typeof SurpriseStatus>;

export const AuditGrade = oneOf("A", "B", "C", "D");
export type AuditGrade = Static<typeof AuditGrade>;

export const ForgeKindSchema = oneOf("autotile", "sprite", "quantize");
export const ForgeMaterialSchema = oneOf("brick", "stone", "moss", "wood", "metal", "basalt");
export const ForgeArchetypeSchema = oneOf(
	"hero",
	"knight",
	"slime",
	"robot",
	"wizard",
	"ghost",
	"dragon",
	"alien",
	"dino",
	"boss",
);
export const ForgeActionSchema = oneOf("walk", "jump", "attack");
export const ForgeSizeSchema = union([int({ min: 16, max: 16 }), int({ min: 24, max: 24 })]);

// ============================================================================
// LAB / ROBOT / SPEECH / GAME SCHEMAS
// ============================================================================

export const VoiceChoice = obj({
	engine: str({ min: 1, max: 40 }),
	voice: str({ min: 1, max: 80 }),
	speed: num({ min: 0.5, max: 2 }),
});
export type VoiceChoice = Static<typeof VoiceChoice>;

export const VoiceResponseSpeed = oneOf("fast", "balanced", "sentence");
export type VoiceResponseSpeed = Static<typeof VoiceResponseSpeed>;

export const SttEngineChoice = oneOf("auto", "tinyasr", "parakeet");
export type SttEngineChoice = Static<typeof SttEngineChoice>;

export const TtsQualityPreset = oneOf("fast", "balanced", "high");
export type TtsQualityPreset = Static<typeof TtsQualityPreset>;

export const VoiceProfile = obj({
	responseSpeed: VoiceResponseSpeed,
	sttEngine: SttEngineChoice,
	ttsQuality: TtsQualityPreset,
	instantReactions: bool(),
});
export type VoiceProfile = Static<typeof VoiceProfile>;

export const DEFAULT_VOICE_PROFILE: VoiceProfile = {
	responseSpeed: "sentence",
	sttEngine: "auto",
	ttsQuality: "high",
	instantReactions: false,
};

export const LabSettings = obj({
	child: str({ min: 1, max: 60 }),
	age: int({ min: 0, max: 18 }),
	language: Language,
	robot: str({ min: 1, max: 40 }),
	spokenRobotName: str({ max: 60 }),
	theme: ThemePreset,
	voice: union([VoiceChoice, nul()]),
	listenPauseSec: num({ min: 0.5, max: 4.0 }),
	/** Optional per-lab daily new-game limit: null inherits Studio default, 0 = unlimited. */
	dailyNewGamesLimit: union([int({ min: 0, max: 50 }), nul()]),
	sources: arr(SourceHost, { max: SOURCES_MAX }),
});
export type LabSettings = Static<typeof LabSettings>;

export const GameRow = obj({
	game: GameId,
	title: str(),
	emoji: str(),
	hidden: bool(),
	size: int(),
	undo: bool(),
	updatedAt: EpochMs,
	tags: arr(str()),
	autoImprove: bool(),
	lastRunAt: EpochMs,
	lastRunDateKey: str(),
	lastRunOutcome: OvernightOutcome,
	lastRunNote: str(),
});
export type GameRow = Static<typeof GameRow>;

export const Voices = obj({
	engines: arr(
		obj({
			id: str(),
			name: str(),
			voices: arr(obj({ id: str(), name: str() })),
			languages: arr(obj({ id: str(), name: str() })),
		}),
	),
	default: obj({ engine: str(), voice: str() }),
});
export type Voices = Static<typeof Voices>;

export const AssetItem = obj({
	kind: str(),
	pack: str(),
	name: str(),
	url: str(),
	size: opt(str()),
	duration: opt(num()),
});
export type AssetItem = Static<typeof AssetItem>;

export const AssetPack = obj({
	pack: str(),
	kind: str(),
	count: int(),
	samples: arr(str()),
	license: opt(str()),
});
export type AssetPack = Static<typeof AssetPack>;

// ============================================================================
// ROBOT, SPEECH & LAB KINDS
// ============================================================================

export const LabApp = arcadePlugin.app("app");
export const StudioView = arcadePlugin.view("studio");

export const Lab = arcadePlugin.workspace("lab", {
	leaf: false,
	make: { atLeast: { people: editor, agents: admin } },
	input: obj({
		child: ChildName,
		age: opt(int({ min: 0, max: 18 })),
		language: opt(Language),
		theme: opt(ThemePreset),
		model: opt(ModelChoiceOrNull),
		robot: opt(RobotName),
		spokenRobotName: opt(SpokenRobotName),
		voice: opt(union([VoiceChoice, nul()])),
		sources: opt(arr(SourceHost, { max: SOURCES_MAX })),
		speechUrl: opt(SpeechUrl),
		speechAttempt: opt(str({ min: 1, max: 100 })),
	}),
	showsThings: true,
});

export const RobotKind = arcadePlugin.thing("robot", {
	version: 1,
	state: {
		settings: LabSettings,
		voiceProfile: VoiceProfile,
		session: union([SessionId, nul()]),
		showing: union([GameId, nul()]),
		speechReady: bool(),
		games: listOf(GameRow),
	},
	methods: {
		more: method(),
		gamesPage: method(obj({ before: opt(EpochMs) }), obj({ rows: arr(GameRow), more: bool() })),
		show: method(obj({ game: union([GameId, nul()]) })),
		gameUrl: method(obj({ game: GameId }), obj({ url: str() })),
		voiceUrl: method(obj({}), obj({ url: str() })),
		manifestUrl: method(obj({ start: opt(str({ max: 256 })) }), obj({ url: str() })),
		reportErrors: method(obj({ game: GameId, errors: arr(ErrorLine, { min: 1, max: ERRORS_MAX }) })),
		saveGame: method(
			obj({
				game: opt(GameId),
				title: Title,
				emoji: Emoji,
				html: str({ min: 1, max: GAME_MAX }),
				tags: opt(arr(str({ min: 1, max: 24 }), { max: 8 })),
			}),
			obj({ game: GameId }),
		),
		editGame: method(
			obj({ game: GameId, oldText: str({ min: 1, max: GAME_MAX }), newText: str({ max: GAME_MAX }) }),
			obj({ size: int() }),
		),
		readGame: method(obj({ game: GameId }), obj({ title: str(), emoji: str(), html: str() })),
		undoGame: method(obj({ game: GameId })),
		gameErrors: method(obj({ game: GameId }), obj({ errors: arr(str()) })),
		searchAssets: method(
			obj({
				query: str({ max: 200 }),
				kind: opt(str({ max: 16 })),
				pack: opt(str({ max: 120 })),
				limit: opt(int({ min: 1, max: 60 })),
			}),
			obj({ count: int(), items: arr(AssetItem) }),
		),
		assetPacks: method(
			obj({ kind: opt(str({ max: 16 })), query: opt(str({ max: 120 })) }),
			obj({ packs: arr(AssetPack) }),
		),
		setSettings: method(
			obj({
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
		),
		setVoiceProfile: method(
			obj({
				responseSpeed: opt(VoiceResponseSpeed),
				sttEngine: opt(SttEngineChoice),
				ttsQuality: opt(TtsQualityPreset),
				instantReactions: opt(bool()),
			}),
		),
		renameGame: method(obj({ game: GameId, title: Title, emoji: opt(Emoji) })),
		hideGame: method(obj({ game: GameId, hidden: bool() })),
		removeGame: method(obj({ game: GameId })),
		voices: method(obj({}), union([Voices, nul()])),
	},
	ticks: {
		play: {
			label: messages.message("tickPlay"),
			gives: [
				"settings",
				"voiceProfile",
				"session",
				"showing",
				"speechReady",
				"games",
				"more",
				"gamesPage",
				"gameUrl",
				"voiceUrl",
				"manifestUrl",
			],
			atLeast: viewer,
		},
		participate: {
			label: messages.message("tickParticipate"),
			gives: ["play", "show", "reportErrors"],
			atLeast: participant,
		},
		build: {
			label: messages.message("tickBuild"),
			gives: [
				"participate",
				"saveGame",
				"editGame",
				"readGame",
				"undoGame",
				"gameErrors",
				"searchAssets",
				"assetPacks",
			],
			atLeast: { people: editor, agents: participant },
		},
		configure: {
			label: messages.message("tickConfigure"),
			gives: ["build", "setSettings", "setVoiceProfile", "renameGame", "hideGame", "removeGame", "voices"],
			atLeast: { people: editor, agents: admin },
		},
	},
	input: obj({
		robot: RobotName,
		child: ChildName,
		age: int({ min: 0, max: 18 }),
		language: Language,
		spokenRobotName: SpokenRobotName,
		theme: ThemePreset,
		voice: union([VoiceChoice, nul()]),
		listenPauseSec: num({ min: 0.5, max: 4.0 }),
		dailyNewGamesLimit: union([int({ min: 0, max: 50 }), nul()]),
		sources: arr(SourceHost, { max: SOURCES_MAX }),
		model: ModelChoiceOrNull,
	}),
});
export type RobotId = IdOf<typeof RobotKind>;
export const RobotId = str<RobotId>();

export const SpeechKind = arcadePlugin.thing("speech", {
	version: 1,
	state: { url: str(), tokenSet: bool() },
	methods: {
		setUrl: method(obj({ url: SpeechUrl })),
		setToken: method(obj({ token: SpeechToken })),
		listVoices: method(obj({}), union([Voices, nul()])),
	},
	ticks: {
		read: { label: messages.message("tickRead"), gives: ["url", "tokenSet"], atLeast: viewer },
		manage: {
			label: messages.message("tickManage"),
			gives: ["read", "setUrl", "setToken", "listVoices"],
			atLeast: admin,
		},
	},
	input: obj({ url: SpeechUrl, attempt: opt(str({ min: 1, max: 100 })) }),
});
export type SpeechId = IdOf<typeof SpeechKind>;
export const SpeechId = str<SpeechId>();

export const SpeechAttempts = arcadePlugin.remote("speech-attempts", {
	version: 1,
	params: {},
	hostAddress: () => Server(),
	admission: obj({}),
	methods: { stage: method(obj({ token: SpeechToken }), obj({ attempt: str() })) },
});

// ============================================================================
// STUDIO SETTINGS, QUOTAS, PREFERENCES, UPGRADES, SURPRISES & AUDITS (1..N LABS)
// ============================================================================

export const ScheduleConfig = obj({
	/** IANA timezone string (empty string = server host timezone or UTC). */
	timezone: str({ max: 64 }),
	overnightEnabled: bool(),
	overnightHour: int({ min: 0, max: 23 }),
	dailyResetEnabled: bool(),
	dailyResetHour: int({ min: 0, max: 23 }),
	dailyResetMinute: int({ min: 0, max: 59 }),
	autoHandoffTokens: int({ min: 10_000, max: 200_000 }),
	autoHandoffIdleMinutes: int({ min: 5, max: 120 }),
});
export type ScheduleConfig = Static<typeof ScheduleConfig>;

export const ModelRoutingConfig = obj({
	/** Empty string = inherit session's configured provider/model. */
	provider: str({ max: 80 }),
	robotModel: str({ max: 80 }),
	builderModel: str({ max: 80 }),
	robotThinking: oneOf("minimal", "low", "medium"),
	builderThinking: oneOf("low", "medium", "high"),
});
export type ModelRoutingConfig = Static<typeof ModelRoutingConfig>;

export const SidecarConfig = obj({
	/** Optional server-side external asset catalog API (e.g. http://127.0.0.1:8012/api). Empty = disabled. */
	assetApiUrl: str({ max: 300 }),
	/** Optional browser-facing base URL for external asset packs (e.g. /assets). Empty = built-in Pixel Forge only. */
	assetBaseUrl: str({ max: 300 }),
});
export type SidecarConfig = Static<typeof SidecarConfig>;

export const TtsPronunciationRule = obj({
	locale: Language,
	pattern: str({ min: 1, max: 64 }),
	replacement: str({ min: 1, max: 64 }),
});
export type TtsPronunciationRule = Static<typeof TtsPronunciationRule>;

export const PipelineSettings = obj({
	/** Default daily new-game limit across all labs (0 = unlimited). */
	defaultDailyNewGamesLimit: int({ min: 0, max: 50 }),
	strictSandboxGuard: bool(),
	enforcePerformanceBudget: bool(),
	oneQuestionRule: bool(),
	autoPolishChecklist: bool(),
	strictPrivacyFilter: bool(),
	includeDownloadButton: bool(),
	maxHtmlKb: int({ min: 32, max: 512 }),
	/** Starts empty in OSS; every lab's configured child name is merged automatically at audit/export time. */
	privacyBlocklist: arr(str({ min: 1, max: 64 }), { max: 100 }),
	schedule: ScheduleConfig,
	modelRouting: ModelRoutingConfig,
	sidecars: SidecarConfig,
	ttsDictionary: arr(TtsPronunciationRule, { max: 100 }),
});
export type PipelineSettings = Static<typeof PipelineSettings>;

export function defaultStudioSettings(): PipelineSettings {
	return {
		defaultDailyNewGamesLimit: 3,
		strictSandboxGuard: true,
		enforcePerformanceBudget: true,
		oneQuestionRule: true,
		autoPolishChecklist: true,
		strictPrivacyFilter: true,
		includeDownloadButton: true,
		maxHtmlKb: 220,
		privacyBlocklist: [],
		schedule: {
			timezone: "",
			overnightEnabled: false,
			overnightHour: 3,
			dailyResetEnabled: false,
			dailyResetHour: 3,
			dailyResetMinute: 30,
			autoHandoffTokens: 45_000,
			autoHandoffIdleMinutes: 15,
		},
		modelRouting: {
			provider: "",
			robotModel: "",
			builderModel: "",
			robotThinking: "low",
			builderThinking: "high",
		},
		sidecars: {
			assetApiUrl: "",
			assetBaseUrl: "",
		},
		ttsDictionary: [],
	};
}

export const ProviderHealth = obj({
	code: ProviderAlertCode,
	robot: union([RobotId, nul()]),
	detail: str(),
	parentMessage: str(),
	kidMessage: str(),
	occurredAt: EpochMs,
});
export type ProviderHealth = Static<typeof ProviderHealth>;

export const HEALTHY_STUDIO: ProviderHealth = {
	code: "none",
	robot: null,
	detail: "",
	parentMessage: "",
	kidMessage: "",
	occurredAt: 0 as EpochMs,
};

export const DailyQuotaRow = obj({
	robot: RobotId,
	dateKey: str(),
	used: int(),
	bonus: int(),
	gameKeys: arr(str()),
	updatedAt: EpochMs,
});
export type DailyQuotaRow = Static<typeof DailyQuotaRow>;

export const QuotaCheckResult = obj({
	robot: RobotId,
	dateKey: str(),
	used: int(),
	limit: int(),
	bonus: int(),
	effectiveLimit: int(),
	remaining: int(),
	unlimited: bool(),
	allowed: bool(),
});
export type QuotaCheckResult = Static<typeof QuotaCheckResult>;

export const IdeaRow = obj({
	idea: IdeaId,
	robot: RobotId,
	title: str(),
	emoji: str(),
	tags: arr(str()),
	notes: str(),
	status: IdeaStatus,
	stars: int(),
	createdAt: EpochMs,
	updatedAt: EpochMs,
});
export type IdeaRow = Static<typeof IdeaRow>;

export const UpgradeRow = obj({
	upgrade: UpgradeId,
	robot: RobotId,
	game: GameId,
	gameTitle: str(),
	featureTitle: str(),
	featureSummary: str(),
	featureTags: arr(str()),
	status: UpgradeStatus,
	createdAt: EpochMs,
	decidedAt: EpochMs,
});
export type UpgradeRow = Static<typeof UpgradeRow>;

export const SurpriseRow = obj({
	surprise: SurpriseId,
	robot: RobotId,
	twist: str(),
	brief: str(),
	status: SurpriseStatus,
	createdAt: EpochMs,
});
export type SurpriseRow = Static<typeof SurpriseRow>;

export const PreferenceRow = obj({
	robot: RobotId,
	tag: str(),
	affinity: int(),
	keeps: int(),
	reverts: int(),
	updatedAt: EpochMs,
});
export type PreferenceRow = Static<typeof PreferenceRow>;

export const AuditRow = obj({
	audit: AuditId,
	robot: RobotId,
	gameTitle: str(),
	grade: AuditGrade,
	score: int(),
	findings: arr(str()),
	sizeKb: int(),
	auditedAt: EpochMs,
});
export type AuditRow = Static<typeof AuditRow>;

export const AuditResult = obj({
	grade: AuditGrade,
	score: int(),
	sizeKb: int(),
	passed: bool(),
	findings: arr(str()),
	privacyLeaks: arr(str()),
});
export type AuditResult = Static<typeof AuditResult>;

export const ExportPrepResult = obj({
	ok: bool(),
	filename: str(),
	html: str(),
	privacyLeaks: arr(str()),
	findings: arr(str()),
	injectedDownloadButton: bool(),
});
export type ExportPrepResult = Static<typeof ExportPrepResult>;

export const ForgeSpriteResult = obj({
	hash: str(),
	relPath: str(),
	url: str(),
	width: int(),
	height: int(),
	frameSize: int(),
	frameCount: int(),
	layoutTag: str(),
	frameNames: arr(str()),
	cached: bool(),
	inferMs: num(),
});
export type ForgeSpriteResult = Static<typeof ForgeSpriteResult>;

export const LabSummary = obj({
	robot: RobotId,
	workspace: WorkspaceId,
	session: str(),
	child: str(),
	age: int(),
	language: Language,
	robotName: str(),
	theme: ThemePreset,
	gamesCount: int(),
	armedCount: int(),
});
export type LabSummary = Static<typeof LabSummary>;

export const StudioSnapshot = obj({
	settings: PipelineSettings,
	health: ProviderHealth,
	labs: arr(LabSummary),
	dailyQuotas: arr(DailyQuotaRow),
	ideas: arr(IdeaRow),
	upgrades: arr(UpgradeRow),
	surprises: arr(SurpriseRow),
	preferences: arr(PreferenceRow),
	audits: arr(AuditRow),
});
export type StudioSnapshot = Static<typeof StudioSnapshot>;

export const OvernightRunResult = obj({
	dateKey: str(),
	dispatched: arr(str()),
	skipped: arr(str()),
});
export type OvernightRunResult = Static<typeof OvernightRunResult>;

export const ModelApplyResult = obj({
	updated: arr(str()),
	skipped: arr(str()),
});
export type ModelApplyResult = Static<typeof ModelApplyResult>;

export const ContextResetResult = obj({
	reset: arr(str()),
	skipped: arr(str()),
});
export type ContextResetResult = Static<typeof ContextResetResult>;

export const StudioKind = arcadePlugin.thing("studio", {
	version: 1,
	seed: { name: "Arcade Studio", input: {} },
	state: {
		settings: PipelineSettings,
		health: ProviderHealth,
		dailyQuotas: listOf(DailyQuotaRow),
		ideas: listOf(IdeaRow),
		upgrades: listOf(UpgradeRow),
		surprises: listOf(SurpriseRow),
		preferences: listOf(PreferenceRow),
		audits: listOf(AuditRow),
	},
	methods: {
		// --- Read (Viewer+) ---
		moreIdeas: method(),
		moreAudits: method(),
		snapshot: method(obj({}), StudioSnapshot),
		checkDailyQuota: method(obj({ robot: RobotId }), QuotaCheckResult),
		auditHtml: method(obj({ html: str({ min: 1, max: GAME_MAX }) }), AuditResult),
		prepareExport: method(
			obj({ slug: str({ min: 1, max: 80 }), html: str({ min: 1, max: GAME_MAX }), language: opt(Language) }),
			ExportPrepResult,
		),

		// --- Participate (Participant+: kids & robot agents) ---
		reportProviderError: method(obj({ robot: opt(RobotId), detail: str({ min: 1, max: 800 }) }), ProviderHealth),
		triggerSurprise: method(obj({ robot: RobotId, twist: opt(str({ max: 140 })) }), SurpriseRow),
		setSurpriseStatus: method(obj({ robot: RobotId, surprise: SurpriseId, status: SurpriseStatus }), SurpriseRow),
		setAutoImprove: method(
			obj({ robot: RobotId, game: GameId, enabled: bool(), tags: opt(arr(str({ min: 1, max: 24 }), { max: 8 })) }),
			GameRow,
		),
		proposeUpgrade: method(
			obj({
				robot: RobotId,
				game: GameId,
				gameTitle: Title,
				featureTitle: Title,
				featureSummary: str({ min: 1, max: 300 }),
				featureTags: arr(str({ min: 1, max: 24 }), { max: 8 }),
			}),
			UpgradeRow,
		),
		decideUpgrade: method(obj({ robot: RobotId, upgrade: UpgradeId, keep: bool() }), UpgradeRow),
		recordPreference: method(
			obj({ robot: RobotId, tag: str({ min: 1, max: 32 }), delta: int({ min: -5, max: 5 }) }),
			PreferenceRow,
		),
		addIdea: method(
			obj({
				robot: RobotId,
				title: Title,
				emoji: opt(Emoji),
				tags: opt(arr(str({ min: 1, max: 24 }), { max: 8 })),
				notes: opt(str({ max: 500 })),
			}),
			IdeaRow,
		),
		updateIdea: method(
			obj({
				robot: RobotId,
				idea: IdeaId,
				status: opt(IdeaStatus),
				notes: opt(str({ max: 500 })),
				tags: opt(arr(str({ min: 1, max: 24 }), { max: 8 })),
			}),
			IdeaRow,
		),
		starIdea: method(obj({ robot: RobotId, idea: IdeaId }), IdeaRow),
		recordAudit: method(obj({ robot: RobotId, gameTitle: Title, html: str({ min: 1, max: GAME_MAX }) }), AuditRow),
		forgeSprite: method(
			obj({
				kind: ForgeKindSchema,
				size: opt(ForgeSizeSchema),
				material: opt(ForgeMaterialSchema),
				archetype: opt(ForgeArchetypeSchema),
				actions: opt(arr(ForgeActionSchema, { min: 1, max: 3 })),
				palette: opt(str({ min: 1, max: 40 })),
				customColors: opt(arr(str({ min: 4, max: 9 }), { max: 7 })),
				seed: opt(int({ min: 0, max: 2_147_483_647 })),
				sourcePath: opt(str({ min: 1, max: 240 })),
			}),
			ForgeSpriteResult,
		),

		// --- Configure (Editor+ / Admin for agents) ---
		grantBonusGames: method(obj({ robot: RobotId, delta: int({ min: 1, max: 20 }) }), QuotaCheckResult),
		clearHealthAlert: method(obj({}), ProviderHealth),
		runOvernightNow: method(obj({}), OvernightRunResult),
		applyModelRouting: method(obj({}), ModelApplyResult),
		resetRobotContext: method(obj({ robot: opt(RobotId) }), ContextResetResult),

		// --- Manage (Admin) ---
		updateSettings: method(
			obj({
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
			PipelineSettings,
		),
		removeIdea: method(obj({ robot: RobotId, idea: IdeaId })),
	},
	ticks: {
		read: {
			label: messages.message("tickRead"),
			gives: [
				"settings",
				"health",
				"dailyQuotas",
				"ideas",
				"upgrades",
				"surprises",
				"preferences",
				"audits",
				"moreIdeas",
				"moreAudits",
				"snapshot",
				"checkDailyQuota",
				"auditHtml",
				"prepareExport",
			],
			atLeast: viewer,
		},
		participate: {
			label: messages.message("tickParticipate"),
			gives: [
				"read",
				"reportProviderError",
				"triggerSurprise",
				"setSurpriseStatus",
				"setAutoImprove",
				"proposeUpgrade",
				"decideUpgrade",
				"recordPreference",
				"addIdea",
				"updateIdea",
				"starIdea",
				"recordAudit",
				"forgeSprite",
			],
			atLeast: participant,
		},
		configure: {
			label: messages.message("tickConfigure"),
			gives: [
				"participate",
				"grantBonusGames",
				"clearHealthAlert",
				"runOvernightNow",
				"applyModelRouting",
				"resetRobotContext",
			],
			atLeast: { people: editor, agents: admin },
		},
		manage: {
			label: messages.message("tickManage"),
			gives: ["configure", "updateSettings", "removeIdea"],
			atLeast: admin,
		},
	},
	input: obj({}),
});
export type StudioId = IdOf<typeof StudioKind>;
export const StudioId = str<StudioId>();
