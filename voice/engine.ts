// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Marsmensch <928334+Marsmensch@users.noreply.github.com>
// Browser voice controller for Arcade GameLab.
// Supports typing-first quiet observation (zero WebSocket/mic), speaker-only mode for instant
// reactions + live TTS, and full duplex microphone capture with 16 kHz Butterworth barge-in DSP.

import { type Watchable, withAbortSignal } from "@earendil-works/pi-roam/v1";
import type { Action, ConversationView } from "@earendil-works/pi-roam/v1/web";
import type { SttEngineChoice, TtsPronunciationRule, TtsQualityPreset, VoiceResponseSpeed } from "../contract.ts";
import { responses } from "./answers.ts";
import { BargeInDetector, type BargeInPhase, Pcm16kResampler } from "./barge-in.ts";
import { type InstantVoiceCache, playVoiceChime } from "./instant-cache.ts";
import { classifyKidIntent, type InstantCategory } from "./instant-phrases.ts";
import { ENDED_TURN_TIMEOUT_MS, Interruption } from "./interruption.ts";
import { SpeechPlayback } from "./playback.ts";
import { bargeInPhase, echoCancellationFor } from "./policy.ts";
import {
	AGENT_AUDIO,
	HUMAN_AUDIO,
	HUMAN_RATE,
	parseRoomFrame,
	type RoomCommand,
	type RoomEvent,
	type RoomMember,
} from "./protocol.ts";
import { isStopCommand, normalizeForTts, SpeechChunker, stripMarkdownForDisplay } from "./speech-text.ts";
import { PendingTranscripts, voiceMessage } from "./transcripts.ts";

export type VoicePhase =
	| "off"
	| "connecting"
	| "listening"
	| "hearing"
	| "thinking"
	| "working"
	| "talking"
	| "preparing"
	| "speaking"
	| "error";

export type VoiceRoom = { readonly address: () => Promise<string> };

export type VoiceChat = {
	readonly view: Watchable<ConversationView | null>;
	readonly chatMode: boolean;
	readonly agentName: string;
	readonly run: Action["overlap"];
	send(text: string, requestId: string): Promise<unknown>;
	stop(): Promise<{ readonly restored: readonly string[] }>;
};

export type VoiceSettings = {
	readonly engine: string;
	readonly voice: string;
	readonly speed: number;
	readonly language?: string;
	readonly spokenRobotName?: string;
	readonly ttsDictionary?: readonly TtsPronunciationRule[];
	readonly responseSpeed?: VoiceResponseSpeed;
	readonly sttEngine?: SttEngineChoice;
	readonly ttsQuality?: TtsQualityPreset;
	readonly instantReactions?: boolean;
};

/** Maps a lab's TTS quality preset to synthesis diffusion steps (`high`/default=5, `balanced`=4, `fast`=3). */
export function ttsStepsForQuality(quality?: TtsQualityPreset): number {
	if (quality === "fast") return 3;
	if (quality === "balanced") return 4;
	return 5;
}

const STT_RATE_HZ = 16000;
const MAX_MIC_CHUNK_SAMPLES = 8000;
const MAX_WS_BUFFERED_BYTES = 64 * 1024;
const MAX_INFLIGHT_SENTENCES = 8;
const MAX_QUEUED_SENTENCES = 32;
const SPEAK_TIMEOUT_MS = 30_000;
const RESUME_TIMEOUT_MS = 1500;
const HEARD_DISPLAY_MS = 5000;
const ERROR_DISPLAY_MS = 8000;
const FOLLOW_UP_OPEN_MS = 600;
const FOLLOW_UP_IDLE_MS = 10_000;
const CHIME_MIC_GUARD_MS = 260;
const UNSET_TOKEN_CODE = 1013;
const UNSET_TOKEN_RETRY_MS = 10_000;
const PERMANENT_CLOSE_CODES = new Set([1008, 4401, 4403]);
const MAX_REMEMBERED_ANSWERS = 200;
const SPOKEN_DEDUP_WINDOW_MS = 20_000;

function normalizeDedupText(text: string): string {
	return stripMarkdownForDisplay(text).toLowerCase().replace(/\s+/g, " ").trim();
}

type MicTrackConstraints = MediaTrackConstraints & { latency?: ConstrainDouble };
type BaselineSnapshot = { readonly maxEntryId: number; readonly liveKey: string | undefined };

function buildMicConstraints(echoCancellation: boolean): MicTrackConstraints {
	return {
		echoCancellation: { ideal: echoCancellation },
		noiseSuppression: { ideal: false },
		autoGainControl: { ideal: false },
		channelCount: { ideal: 1 },
		sampleRate: { ideal: 48000 },
		latency: { ideal: 0.02 },
	};
}

function addBounded(set: Set<string>, key: string): void {
	set.delete(key);
	set.add(key);
	while (set.size > MAX_REMEMBERED_ANSWERS) {
		const oldest = set.values().next().value;
		if (oldest === undefined) break;
		set.delete(oldest);
	}
}

function setBounded(map: Map<string, string>, key: string, value: string): void {
	map.delete(key);
	map.set(key, value);
	while (map.size > MAX_REMEMBERED_ANSWERS) {
		const oldest = map.keys().next().value;
		if (oldest === undefined) break;
		map.delete(oldest);
	}
}

function watchConversation(
	watchable: Watchable<ConversationView | null>,
	overlap: Action["overlap"],
	onValue: (view: ConversationView | null) => void,
	onFail: (reason: string) => void,
): () => void {
	const abort = new AbortController();
	let watcher: { stop?: () => unknown } | undefined;
	void overlap((ctx) => watchable.watch(withAbortSignal(abort.signal, ctx))).then((res) => {
		if (res.kind === "failed") {
			if (!abort.signal.aborted) onFail(res.error);
			return;
		}
		watcher = res.value as unknown as { stop?: () => unknown };
		if (abort.signal.aborted) {
			void watcher?.stop?.();
			return;
		}
		onValue(res.value.value);
		res.value.start(async (msg) => {
			if (abort.signal.aborted) return;
			if (msg.kind === "value") onValue(msg.value);
		});
	});
	return () => {
		abort.abort();
		void watcher?.stop?.();
	};
}

function captureBaseline(view: ConversationView): BaselineSnapshot {
	let maxEntryId = -1;
	for (const entry of view.entries) {
		if (entry.id > maxEntryId) maxEntryId = entry.id;
	}
	const liveKey = responses(view).find((a) => !a.done)?.key;
	return { maxEntryId, liveKey };
}

const isContextRunning = (ctx: AudioContext): boolean => ctx.state === "running";
const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

export class VoiceEngine {
	phase: VoicePhase = "off";
	error: string | undefined;
	heard: string | undefined;
	saying: string | undefined;
	lastReplyText: string | undefined;
	audioBlocked = false;

	readonly #room: VoiceRoom;
	readonly #getChat: () => VoiceChat | undefined;
	readonly #getSettings: () => VoiceSettings;
	readonly #notify: () => void;
	readonly #isProducer: () => boolean;
	readonly #instant: InstantVoiceCache | undefined;

	#running = false;
	#textOnly = false;
	#speechOutputEnabled = true;
	#playing = false;
	#muted = false;
	#autoMuteAfterUtterance = false;
	#pauseSeconds: number | undefined;
	#startingPromise: Promise<void> | undefined;
	#lifecycleGen = 0;
	#connectGeneration = 0;
	#permanentlyClosed = false;
	#reconnectDelayMs = 2000;
	#reconnectTimer: ReturnType<typeof setTimeout> | undefined;
	#turnExpiryTimer: ReturnType<typeof setTimeout> | undefined;

	#socket: WebSocket | undefined;
	#micStream: MediaStream | undefined;
	#micCtx: AudioContext | undefined;
	#micSource: MediaStreamAudioSourceNode | undefined;
	#micProc: ScriptProcessorNode | undefined;
	#echoCancellation = true;
	#reopenQueue: Promise<void> = Promise.resolve();
	#wakeLock: WakeLockSentinel | undefined;

	#boundView: Watchable<ConversationView | null> | undefined;
	#stopWatching: (() => void) | undefined;
	#baseline: BaselineSnapshot | undefined;
	#busy = false;
	#working = false;
	#userSpeaking = false;
	#ignoreMicUntil = 0;
	#meId: string | undefined;
	#roomRole: "owner" | "guest" | undefined;
	#sentVoiceConfigSig: string | undefined;
	#hadEngineOverride = false;
	#hadVoiceOverride = false;
	#hadSttEngineOverride = false;
	readonly #tabId =
		typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
			? crypto.randomUUID()
			: `${Date.now()}-${Math.random().toString(36).slice(2)}`;
	#leaderChannel: BroadcastChannel | undefined;
	#isLeaderTab = true;
	readonly #onTabActive = (): void => {
		if (typeof document === "undefined" || document.visibilityState === "visible") {
			this.#claimLeadership();
		}
	};

	#fillerSeq = 0;
	#fillerTimer: ReturnType<typeof setTimeout> | undefined;
	#heardTimer: ReturnType<typeof setTimeout> | undefined;
	#errorTimer: ReturnType<typeof setTimeout> | undefined;
	#lastSpokenEndedWithQuestion = false;
	#inFollowUpWindow = false;
	#followUpOpenTimer: ReturnType<typeof setTimeout> | undefined;
	#followUpIdleTimer: ReturnType<typeof setTimeout> | undefined;

	readonly #skipAnswers = new Set<string>();
	readonly #displaySkipped = new Set<string>();
	readonly #displayedReplyByKey = new Map<string, string>();
	readonly #silencedAnswers = new Set<string>();
	readonly #spokenTexts = new Map<string, number>();
	readonly #chunkers = new Map<string, { readonly chunker: SpeechChunker; lastText: string }>();
	readonly #sentenceCounters = new Map<string, number>();
	readonly #sentenceLabels = new Map<string, string>();
	readonly #inflightTts = new Map<string, ReturnType<typeof setTimeout>>();
	readonly #queuedSentences: { readonly id: string; readonly text: string }[] = [];
	readonly #utteranceRates = new Map<string, number>();
	readonly #members = new Map<string, RoomMember>();
	readonly #remoteTalkers = new Set<string>();

	readonly #bargeIn = new BargeInDetector(STT_RATE_HZ);
	readonly #resampler = new Pcm16kResampler();
	readonly #interruption: Interruption;
	readonly #playback: SpeechPlayback;
	readonly #transcripts: PendingTranscripts;
	readonly #onDeviceChange = (): void => {
		this.#syncOutputEchoCancellation();
	};

	constructor(
		room: VoiceRoom,
		chat: () => VoiceChat | undefined,
		settings: () => VoiceSettings,
		onChange: () => void,
		producer: () => boolean,
		instant?: InstantVoiceCache,
	) {
		this.#room = room;
		this.#getChat = chat;
		this.#getSettings = settings;
		this.#notify = onChange;
		this.#isProducer = producer;
		this.#instant = instant;

		this.#interruption = new Interruption({
			state: () => {
				const c = this.#getChat();
				return {
					busy: this.#busy,
					speaking: this.#isSpeaking(),
					chatMode: c?.chatMode ?? false,
					agentName: c?.agentName,
					said: () => this.#recentAnswerTexts(),
				};
			},
			cutSpeech: () => this.#silenceCurrentAnswers("barge-in", true),
			stopRun: () => {
				const c = this.#getChat();
				if (c) this.#transcripts.stopping(c.stop());
			},
			dropStream: () => {
				this.#bargeIn.resetStreaming();
				this.#sendCommand({ type: "reset" });
				this.#refreshPhase();
			},
			log: (msg) => this.#debug(msg),
		});

		this.#playback = new SpeechPlayback({
			log: (msg) => this.#debug(msg),
			setMicInputBlockedUntil: (ts) => {
				this.#ignoreMicUntil = ts;
			},
			onSpeakingChange: (active) => {
				this.#refreshPhase();
				if (!active) {
					const openFollowUp =
						this.#running &&
						!this.#playing &&
						this.#micStream !== undefined &&
						this.#speechOutputEnabled &&
						this.#autoMuteAfterUtterance &&
						this.#muted &&
						this.#lastSpokenEndedWithQuestion &&
						this.#inflightTts.size === 0 &&
						this.#queuedSentences.length === 0;
					this.#lastSpokenEndedWithQuestion = false;
					if (openFollowUp) this.#scheduleFollowUpWindow();
				}
			},
			onPlaybackAudio: (samples, rate) => this.#bargeIn.handlePlaybackAudio(samples, rate),
			onStalled: () => {
				this.#lastSpokenEndedWithQuestion = false;
				if (this.#running) this.#markAudioBlocked();
			},
			onContextState: (ctx) => {
				if (this.#running && ctx.state === "running" && this.audioBlocked) {
					this.audioBlocked = false;
					this.#clearError();
					this.#refreshPhase();
				}
			},
		});

		this.#transcripts = new PendingTranscripts({
			target: () => this.#getChat(),
			busy: () => this.#busy,
			log: (msg) => this.#debug(msg),
			onError: (msg) => this.#showError(msg),
			onChange: () => this.#refreshPhase(),
		});
	}

	get running(): boolean {
		return this.#running;
	}

	get micReady(): boolean {
		return this.#micStream !== undefined;
	}

	get starting(): boolean {
		return this.#startingPromise !== undefined;
	}

	get muted(): boolean {
		return this.#muted;
	}

	get reading(): boolean {
		return this.#running && this.#isSpeaking();
	}

	get speechOutputEnabled(): boolean {
		return this.#speechOutputEnabled;
	}

	setSpeechOutputEnabled(enabled: boolean): void {
		if (enabled === this.#speechOutputEnabled) return;
		this.#speechOutputEnabled = enabled;
		if (!enabled) {
			for (const key of this.#chunkers.keys()) addBounded(this.#silencedAnswers, key);
			for (const id of this.#inflightTts.keys()) {
				const dash = id.lastIndexOf("-");
				if (dash > 0) addBounded(this.#silencedAnswers, id.slice(0, dash));
			}
			this.#cancelAllSpeech("speech muted");
			this.#inFollowUpWindow = false;
			this.#lastSpokenEndedWithQuestion = false;
			if (this.#muted && !this.#micStream) {
				this.#closeSocketIdle();
			}
		}
		this.#refreshPhase();
	}

	setPlaying(playing: boolean): void {
		if (playing === this.#playing) return;
		this.#playing = playing;
		if (playing) {
			clearTimeout(this.#followUpOpenTimer);
			clearTimeout(this.#followUpIdleTimer);
			this.#inFollowUpWindow = false;
			this.#lastSpokenEndedWithQuestion = false;
			if (!this.#muted) this.setMuted(true);
		}
	}

	setAutoMuteAfterUtterance(enabled: boolean): void {
		this.#autoMuteAfterUtterance = enabled;
	}

	setPause(seconds: number): void {
		this.#pauseSeconds = seconds;
		this.#sendPauseConfig();
	}

	voiceChanged(): void {
		this.#ensureVoiceConfig();
	}

	unmuteWithChime(): void {
		if (!this.#running || !this.#micStream || this.#playing) return;
		this.playListenChime();
		this.#ignoreMicUntil = Date.now() + CHIME_MIC_GUARD_MS;
		this.setMuted(false);
	}

	clearReplyText(echoUserText?: string): void {
		const view = this.#readView();
		for (const ans of view ? responses(view) : []) addBounded(this.#displaySkipped, ans.key);
		this.lastReplyText = undefined;
		if (echoUserText?.trim()) this.#showHeard(echoUserText.trim());
		this.#refreshPhase();
	}

	unlockAudio(): void {
		this.#claimLeadership();
		if (!this.#speechOutputEnabled) return;
		if (this.#playback.existingContext?.state === "running") return;
		const ctx = this.#playback.context();
		void ctx
			.resume()
			.catch(() => {})
			.then(() => {
				if (this.#running && isContextRunning(ctx) && this.audioBlocked) {
					this.audioBlocked = false;
					this.#clearError();
					this.#refreshPhase();
				}
			});
	}

	playSurpriseReaction(): void {
		this.#claimLeadership();
		this.lastReplyText = undefined;
		if (!this.#speechOutputEnabled) return;
		if (this.#isSpeaking()) this.#silenceCurrentAnswers("new surprise");
		if (!this.#running) this.startSpeakerOnly();
		if (!this.#instant) {
			this.unlockAudio();
			return;
		}
		const seq = ++this.#fillerSeq;
		clearTimeout(this.#fillerTimer);
		const ctx = this.#playback.context();
		void ctx
			.resume()
			.catch(() => {})
			.then(() => {
				if (!this.#running || seq !== this.#fillerSeq || !this.#speechOutputEnabled) return;
				playVoiceChime(ctx, "surprise");
				if (this.#getSettings().instantReactions !== true) return;
				clearTimeout(this.#fillerTimer);
				this.#fillerTimer = setTimeout(() => {
					if (!this.#running || seq !== this.#fillerSeq || !this.#speechOutputEnabled) return;
					void this.#playInstantClip("surprise");
				}, 220);
			});
	}

	playTypedReaction(text: string): void {
		this.#claimLeadership();
		this.clearReplyText(text);
		if (isStopCommand(text)) {
			if (this.#isSpeaking()) this.#silenceCurrentAnswers("typed stop");
			return;
		}
		if (!this.#speechOutputEnabled) return;
		if (this.#isSpeaking()) this.#silenceCurrentAnswers("new typed message");
		if (!this.#running) this.startSpeakerOnly();
		this.unlockAudio();
		if (this.#getSettings().instantReactions === true) {
			void this.#playInstantClip(classifyKidIntent(text));
		}
	}

	playListenChime(): void {
		if (!this.#speechOutputEnabled) return;
		const ctx = this.#playback.context();
		void ctx
			.resume()
			.catch(() => {})
			.then(() => {
				if (this.#speechOutputEnabled) playVoiceChime(ctx, "listen-start");
			});
	}

	/** Starts quiet observation mode (no WebSocket, no microphone) for zero-sidecar typing labs. */
	startTextOnly(): void {
		if (this.#running) return;
		clearTimeout(this.#reconnectTimer);
		this.#reconnectTimer = undefined;
		this.#connectGeneration += 1;
		this.#lifecycleGen += 1;
		this.#permanentlyClosed = false;
		this.#running = true;
		this.#textOnly = true;
		this.error = undefined;
		this.audioBlocked = false;
		this.#muted = true;
		this.#baseline = undefined;
		this.#skipAnswers.clear();
		this.#displayedReplyByKey.clear();
		const view = this.#readView();
		if (view) this.#baseline = captureBaseline(view);
		this.rebind();
		this.#refreshPhase();
	}

	/** Opens the speech room for audio playback only, without requesting microphone permission. */
	startSpeakerOnly(): void {
		this.#textOnly = false;
		this.#permanentlyClosed = false;
		if (this.#running) {
			if (!this.#socket) {
				clearTimeout(this.#reconnectTimer);
				this.#reconnectTimer = undefined;
				this.rebind();
				this.#connectRoom();
			}
			this.#refreshPhase();
			return;
		}
		clearTimeout(this.#reconnectTimer);
		this.#reconnectTimer = undefined;
		this.#lifecycleGen += 1;
		this.#running = true;
		this.error = undefined;
		this.audioBlocked = false;
		this.#muted = true;
		this.#setPhase("connecting");
		this.#baseline = undefined;
		this.#skipAnswers.clear();
		this.#displayedReplyByKey.clear();
		const view = this.#readView();
		if (view) this.#baseline = captureBaseline(view);
		this.rebind();
		this.#connectRoom();
	}

	setMuted(muted: boolean): void {
		if (this.#playing && !muted) return;
		clearTimeout(this.#followUpOpenTimer);
		clearTimeout(this.#followUpIdleTimer);
		if (muted === this.#muted) return;
		this.#muted = muted;
		for (const track of this.#micStream?.getAudioTracks() ?? []) {
			track.enabled = !muted;
		}
		if (this.#micCtx) {
			if (muted) void this.#micCtx.suspend().catch(() => {});
			else void this.#micCtx.resume().catch(() => {});
		}
		if (muted) {
			this.#inFollowUpWindow = false;
			clearTimeout(this.#turnExpiryTimer);
			this.#sendCommand({ type: "reset" });
			this.#bargeIn.resetStreaming();
			const held = this.#interruption.reset();
			this.#userSpeaking = false;
			if (held.text) this.#deliverUtterance(held.text, held.stopped);
			if (!this.#speechOutputEnabled && !this.#micStream) {
				this.#closeSocketIdle();
			}
		}
		this.#refreshPhase();
	}

	/** Starts or upgrades to live microphone capture (must be invoked from a user gesture). */
	async start(): Promise<void> {
		this.#claimLeadership();
		if (this.#startingPromise) return this.#startingPromise;
		if (this.#running && this.#micStream) return;
		const work = this.#startMicrophone();
		this.#startingPromise = work;
		try {
			await work;
		} finally {
			if (this.#startingPromise === work) this.#startingPromise = undefined;
		}
	}

	stop(): void {
		if (!this.#running) return;
		this.#running = false;
		this.#transcripts.clear();
		this.#cleanup();
		this.error = undefined;
		this.audioBlocked = false;
		this.#setPhase("off");
	}

	rebind(): void {
		if (!this.#running) return;
		this.#ensureVoiceConfig();
		if (this.#transcripts.size > 0) void this.#transcripts.flush();
		const chat = this.#getChat();
		const view = chat?.view;
		if (view === this.#boundView) return;
		this.#stopWatching?.();
		this.#stopWatching = undefined;
		this.#boundView = view;
		this.#busy = false;
		this.#working = false;
		this.#baseline = undefined;
		this.#chunkers.clear();
		this.#sentenceCounters.clear();
		this.#skipAnswers.clear();
		this.#displayedReplyByKey.clear();
		if (chat && view) {
			this.#stopWatching = watchConversation(
				view,
				chat.run,
				(next) => this.#onConversationUpdate(next),
				(reason) => {
					this.#boundView = undefined;
					this.#showError(`Conversation unavailable: ${reason}`);
				},
			);
		}
		this.#refreshPhase();
	}

	interrupt(): void {
		if (!this.#isSpeaking()) return;
		this.#silenceCurrentAnswers("tap");
		this.#refreshPhase();
	}

	unblock(): void {
		for (const ctx of [this.#playback.existingContext, this.#micCtx]) {
			void ctx
				?.resume()
				.catch(() => {})
				.then(() => this.#verifyAudioContext(ctx));
		}
	}

	async #startMicrophone(): Promise<void> {
		if (this.#playing) return;
		if (this.#running && this.#micStream) return;
		const upgrading = this.#running && !this.#micStream;
		const gen = upgrading ? this.#lifecycleGen : ++this.#lifecycleGen;
		const wasPermanentlyClosed = this.#permanentlyClosed;
		this.#permanentlyClosed = false;
		if (!upgrading) {
			clearTimeout(this.#reconnectTimer);
			this.#reconnectTimer = undefined;
			this.#running = true;
			this.error = undefined;
			this.audioBlocked = false;
			this.#setPhase("connecting");
			this.#baseline = undefined;
			this.#skipAnswers.clear();
			this.#displayedReplyByKey.clear();
			const view = this.#readView();
			if (view) this.#baseline = captureBaseline(view);
		}
		this.#muted = false;
		let micCtx: AudioContext | undefined;
		try {
			// Create & resume synchronously inside the user gesture for iOS/Safari autoplay rules.
			micCtx = new AudioContext();
			void micCtx.resume().catch(() => {});
			this.#echoCancellation = true;
			const stream = await this.#openMicStream(true);
			if (!this.#running || gen !== this.#lifecycleGen) {
				for (const track of stream.getTracks()) track.stop();
				void micCtx.close().catch(() => {});
				return;
			}
			if (this.#playing) {
				for (const track of stream.getTracks()) track.stop();
				void micCtx.close().catch(() => {});
				if (upgrading) {
					this.#permanentlyClosed = wasPermanentlyClosed;
					this.#refreshPhase();
				} else {
					this.#running = false;
					this.#cleanup();
					this.#setPhase("off");
				}
				return;
			}
			for (const track of stream.getAudioTracks()) track.enabled = !this.#muted;
			this.#micStream = stream;
			this.#micCtx = micCtx;
			this.#micSource = micCtx.createMediaStreamSource(stream);
			const proc = micCtx.createScriptProcessor(1024, 1, 1);
			proc.onaudioprocess = (ev) => {
				this.#processMicSamples(ev.inputBuffer.getChannelData(0), ev.inputBuffer.sampleRate);
			};
			const silent = micCtx.createGain();
			silent.gain.value = 0;
			this.#micSource.connect(proc);
			proc.connect(silent);
			silent.connect(micCtx.destination);
			this.#micProc = proc;
			const boundCtx = micCtx;
			boundCtx.onstatechange = () => this.#verifyAudioContext(boundCtx);
			this.#syncOutputEchoCancellation();
			navigator.mediaDevices?.addEventListener("devicechange", this.#onDeviceChange);
			const lock = await navigator.wakeLock?.request("screen").catch(() => undefined);
			if (!this.#running || gen !== this.#lifecycleGen) {
				void lock?.release().catch(() => {});
				return;
			}
			this.#wakeLock = lock;
		} catch (err) {
			if (gen !== this.#lifecycleGen) {
				void micCtx?.close().catch(() => {});
				return;
			}
			if (upgrading) {
				this.#teardownMicrophone(micCtx);
				this.#muted = true;
				this.#permanentlyClosed = wasPermanentlyClosed;
				if (!wasPermanentlyClosed && !this.#socket && !this.#textOnly && this.#speechOutputEnabled) {
					clearTimeout(this.#reconnectTimer);
					this.#reconnectTimer = undefined;
					this.#connectRoom();
				}
				this.#showError(errorText(err));
				return;
			}
			void micCtx?.close().catch(() => {});
			this.#running = false;
			this.#cleanup();
			this.error = errorText(err);
			this.#setPhase("error");
			return;
		}
		if (!this.#running || gen !== this.#lifecycleGen) return;
		this.#textOnly = false;
		if (!upgrading || !this.#socket) {
			this.rebind();
			this.#connectRoom();
		} else {
			this.#refreshPhase();
		}
		this.#verifyAudioContext(this.#micCtx);
	}

	#teardownMicrophone(fallbackCtx?: AudioContext): void {
		navigator.mediaDevices?.removeEventListener("devicechange", this.#onDeviceChange);
		this.#micProc?.disconnect();
		this.#micProc = undefined;
		this.#micSource?.disconnect();
		this.#micSource = undefined;
		for (const track of this.#micStream?.getTracks() ?? []) track.stop();
		this.#micStream = undefined;
		const ctx = this.#micCtx ?? fallbackCtx;
		if (ctx) ctx.onstatechange = null;
		void ctx?.close().catch(() => {});
		this.#micCtx = undefined;
	}

	#cleanup(): void {
		clearTimeout(this.#reconnectTimer);
		this.#reconnectTimer = undefined;
		clearTimeout(this.#turnExpiryTimer);
		this.#turnExpiryTimer = undefined;
		clearTimeout(this.#heardTimer);
		this.#heardTimer = undefined;
		clearTimeout(this.#errorTimer);
		clearTimeout(this.#fillerTimer);
		clearTimeout(this.#followUpOpenTimer);
		clearTimeout(this.#followUpIdleTimer);
		this.#fillerSeq += 1;
		this.#lifecycleGen += 1;
		this.#connectGeneration += 1;
		this.#permanentlyClosed = false;
		this.#textOnly = false;
		this.#lastSpokenEndedWithQuestion = false;
		this.#inFollowUpWindow = false;
		this.#sentenceLabels.clear();
		this.#instant?.dropDecoded();
		this.#stopWatching?.();
		this.#stopWatching = undefined;
		this.#boundView = undefined;
		this.#socket?.close();
		this.#socket = undefined;
		this.#roomRole = undefined;
		this.#sentVoiceConfigSig = undefined;
		this.#hadEngineOverride = false;
		this.#hadVoiceOverride = false;
		this.#hadSttEngineOverride = false;
		this.#teardownLeaderChannel();
		this.#cancelAllSpeech("voice stopped");
		this.#playback.close();
		this.#teardownMicrophone();
		void this.#wakeLock?.release().catch(() => {});
		this.#wakeLock = undefined;
		this.#skipAnswers.clear();
		this.#displaySkipped.clear();
		this.#displayedReplyByKey.clear();
		this.#spokenTexts.clear();
		this.#chunkers.clear();
		this.#silencedAnswers.clear();
		this.#sentenceCounters.clear();
		this.#members.clear();
		this.#remoteTalkers.clear();
		this.#baseline = undefined;
		this.#userSpeaking = false;
		this.#busy = false;
		this.#working = false;
		this.#bargeIn.resetStreaming();
		this.#interruption.reset();
		this.#resampler.reset();
		this.heard = undefined;
		this.lastReplyText = undefined;
	}

	#closeSocketIdle(): void {
		clearTimeout(this.#reconnectTimer);
		this.#reconnectTimer = undefined;
		this.#connectGeneration += 1;
		const old = this.#socket;
		this.#socket = undefined;
		this.#roomRole = undefined;
		this.#sentVoiceConfigSig = undefined;
		this.#hadEngineOverride = false;
		this.#hadVoiceOverride = false;
		this.#hadSttEngineOverride = false;
		this.#remoteTalkers.clear();
		this.#teardownLeaderChannel();
		try {
			old?.close();
		} catch {}
	}

	#scheduleReconnect(waitMs: number): void {
		clearTimeout(this.#reconnectTimer);
		const gen = this.#connectGeneration;
		this.#reconnectTimer = setTimeout(() => {
			this.#reconnectTimer = undefined;
			if (
				this.#running &&
				!this.#textOnly &&
				!this.#socket &&
				!this.#permanentlyClosed &&
				gen === this.#connectGeneration
			) {
				this.#connectRoom();
			}
		}, waitMs);
	}

	#connectRoom(): void {
		clearTimeout(this.#reconnectTimer);
		this.#reconnectTimer = undefined;
		const gen = ++this.#connectGeneration;
		void this.#room.address().then(
			(urlPath) => {
				if (this.#running && !this.#textOnly && gen === this.#connectGeneration && !this.#socket) {
					this.#openSocket(urlPath);
				}
			},
			(err: unknown) => {
				if (!this.#running || this.#textOnly || gen !== this.#connectGeneration) return;
				if (this.#speechOutputEnabled || !this.#muted) {
					this.#showError(`Voice room unavailable: ${errorText(err)}; retrying`, true);
				}
				const wait = this.#reconnectDelayMs;
				this.#reconnectDelayMs = Math.min(15_000, this.#reconnectDelayMs * 2);
				this.#scheduleReconnect(wait);
			},
		);
	}

	#openSocket(urlPath: string): void {
		clearTimeout(this.#reconnectTimer);
		this.#reconnectTimer = undefined;
		this.#permanentlyClosed = false;
		this.#setupLeaderChannel(urlPath);
		const ws = new WebSocket(`${location.origin.replace(/^http/, "ws")}${urlPath}`);
		ws.binaryType = "arraybuffer";
		this.#socket = ws;
		this.#roomRole = undefined;
		this.#sentVoiceConfigSig = undefined;
		this.#hadEngineOverride = false;
		this.#hadVoiceOverride = false;
		this.#hadSttEngineOverride = false;

		ws.onopen = () => {
			if (this.#socket !== ws) return;
			this.#reconnectDelayMs = 2000;
			this.#refreshPhase();
		};
		ws.onmessage = (ev) => {
			if (this.#socket !== ws) return;
			if (ev.data instanceof ArrayBuffer) {
				this.#handleBinaryFrame(new Uint8Array(ev.data));
				return;
			}
			try {
				this.#handleRoomEvent(JSON.parse(String(ev.data)) as RoomEvent);
			} catch (err) {
				console.error("[voice] malformed room event", err);
			}
		};
		ws.onerror = () => {
			if (this.#socket === ws) this.#debug("room socket error");
		};
		ws.onclose = (ev) => {
			if (this.#socket !== ws || !this.#running) return;
			this.#socket = undefined;
			this.#roomRole = undefined;
			this.#sentVoiceConfigSig = undefined;
			this.#hadEngineOverride = false;
			this.#hadVoiceOverride = false;
			this.#hadSttEngineOverride = false;
			this.#userSpeaking = false;
			clearTimeout(this.#turnExpiryTimer);
			const held = this.#interruption.reset();
			this.#bargeIn.resetStreaming();
			this.#remoteTalkers.clear();
			this.#cancelAllSpeech("room closed", false, false);
			const unset = ev.code === UNSET_TOKEN_CODE;
			const permanent = PERMANENT_CLOSE_CODES.has(ev.code);
			if (permanent) {
				this.#permanentlyClosed = true;
				this.#muted = true;
				this.#teardownMicrophone();
			}
			if (held.text) this.#deliverUtterance(held.text, held.stopped, false);

			const codeSuffix = ev.code && ev.code !== 1000 && ev.code !== 1005 ? ` (${ev.code})` : "";
			const reasonSuffix = ev.reason ? `: ${ev.reason}` : "";
			if (this.#speechOutputEnabled || !this.#muted) {
				this.#showError(
					unset
						? ev.reason
						: permanent
							? `Speech service rejected connection${codeSuffix}${reasonSuffix}`
							: `Speech service disconnected${codeSuffix}${reasonSuffix}; reconnecting`,
					true,
				);
			}
			if (permanent) {
				this.#refreshPhase();
				return;
			}
			const wait = unset ? UNSET_TOKEN_RETRY_MS : this.#reconnectDelayMs;
			if (!unset) this.#reconnectDelayMs = Math.min(15_000, this.#reconnectDelayMs * 2);
			this.#scheduleReconnect(wait);
		};
	}

	#sendCommand(cmd: RoomCommand): void {
		if (this.#socket?.readyState === WebSocket.OPEN) {
			this.#socket.send(JSON.stringify(cmd));
		}
	}

	#sendPauseConfig(): void {
		if (this.#pauseSeconds !== undefined) this.#sendCommand({ type: "vad", silence: this.#pauseSeconds });
	}

	#setupLeaderChannel(urlPath: string): void {
		this.#teardownLeaderChannel();
		this.#isLeaderTab = true;
		if (typeof BroadcastChannel === "undefined") return;
		try {
			// Strip signed query/hash tokens so all tabs for the same lab share leader election without leaking tokens.
			const channelPath = urlPath.split(/[?#]/, 1)[0] ?? urlPath;
			const channel = new BroadcastChannel(`arcade-gamelab-voice:${channelPath}`);
			this.#leaderChannel = channel;
			channel.onmessage = (ev: MessageEvent) => {
				const msg = ev.data as { readonly type?: string; readonly tabId?: string } | null;
				if (msg?.type === "claim" && msg.tabId && msg.tabId !== this.#tabId) {
					this.#yieldLeadership();
				}
			};
			if (typeof document !== "undefined") {
				document.addEventListener("visibilitychange", this.#onTabActive);
			}
			if (typeof window !== "undefined") {
				window.addEventListener("focus", this.#onTabActive);
			}
			const isVisible = typeof document === "undefined" || document.visibilityState !== "hidden";
			this.#isLeaderTab = isVisible;
			if (isVisible) {
				channel.postMessage({ type: "claim", tabId: this.#tabId });
			}
		} catch {
			// BroadcastChannel unavailable in restricted contexts
		}
	}

	#claimLeadership(): void {
		if (!this.#isLeaderTab) {
			this.#isLeaderTab = true;
			this.#ensureVoiceConfig();
		}
		try {
			this.#leaderChannel?.postMessage({ type: "claim", tabId: this.#tabId });
		} catch {}
	}

	#yieldLeadership(): void {
		if (!this.#isLeaderTab) return;
		this.#isLeaderTab = false;
		if (!this.#muted) this.setMuted(true);
		this.#cancelAllSpeech("yielded to active tab", false, false);
		this.#refreshPhase();
	}

	#teardownLeaderChannel(): void {
		if (typeof document !== "undefined") {
			document.removeEventListener("visibilitychange", this.#onTabActive);
		}
		if (typeof window !== "undefined") {
			window.removeEventListener("focus", this.#onTabActive);
		}
		try {
			this.#leaderChannel?.close();
		} catch {}
		this.#leaderChannel = undefined;
		this.#isLeaderTab = true;
	}

	#canConfigureRoom(): boolean {
		return this.#isLeaderTab && (this.#roomRole === "owner" || this.#isProducer());
	}

	#ensureVoiceConfig(force = false): void {
		if (!this.#canConfigureRoom() || this.#socket?.readyState !== WebSocket.OPEN) return;
		const cfg = this.#getSettings();
		const engineVal = cfg.engine || "";
		const voiceVal = cfg.voice || "";
		const sttVal = cfg.sttEngine && cfg.sttEngine !== "auto" ? cfg.sttEngine : "";
		const ttsSteps = ttsStepsForQuality(cfg.ttsQuality);
		const sig = JSON.stringify({
			engine: engineVal,
			voice: voiceVal,
			speed: cfg.speed,
			language: cfg.language ?? "",
			sttEngine: sttVal || "auto",
			ttsSteps,
		});
		if (!force && sig === this.#sentVoiceConfigSig) return;
		const cmd: RoomCommand = {
			type: "config",
			...(engineVal ? { engine: engineVal } : this.#hadEngineOverride ? { engine: "" } : {}),
			...(voiceVal ? { voice: voiceVal } : this.#hadVoiceOverride ? { voice: "" } : {}),
			speed: cfg.speed,
			...(cfg.language ? { language: cfg.language } : {}),
			...(sttVal ? { sttEngine: sttVal } : this.#hadSttEngineOverride ? { sttEngine: "auto" } : {}),
			ttsSteps,
		};
		this.#hadEngineOverride = engineVal !== "";
		this.#hadVoiceOverride = voiceVal !== "";
		this.#hadSttEngineOverride = sttVal !== "";
		this.#sentVoiceConfigSig = sig;
		this.#sendCommand(cmd);
	}

	#handleBinaryFrame(raw: Uint8Array): void {
		const frame = parseRoomFrame(raw);
		if (!frame || !this.#speechOutputEnabled || !this.#isLeaderTab) return;
		if (frame.kind === HUMAN_AUDIO) {
			this.#playback.pushHumanAudio(frame.id, frame.pcm, HUMAN_RATE);
		} else if (
			frame.kind === AGENT_AUDIO &&
			this.#inflightTts.has(frame.id) &&
			!this.#isUtteranceSilenced(frame.id)
		) {
			this.#playback.pushPcmAudio(frame.pcm, this.#utteranceRates.get(frame.id));
		}
	}

	#handleRoomEvent(ev: RoomEvent): void {
		switch (ev.type) {
			case "welcome":
				this.#clearError();
				this.#meId = ev.you.id;
				this.#roomRole = ev.you.role;
				this.#members.clear();
				for (const m of ev.members) this.#members.set(m.id, m);
				this.#sendPauseConfig();
				this.#ensureVoiceConfig(true);
				if (ev.current) this.#onTtsStart(ev.current.id, ev.current.sampleRate);
				this.#dispatchQueuedSentences();
				break;
			case "member_joined":
			case "member_updated":
				this.#members.set(ev.member.id, ev.member);
				break;
			case "member_left":
				this.#members.delete(ev.member.id);
				this.#remoteTalkers.delete(ev.member.id);
				this.#playback.removeHuman(ev.member.id);
				break;
			case "speak_ack":
				if (ev.duplicate) this.#onTtsEnd(ev.id, "done");
				break;
			case "tts_start":
				this.#onTtsStart(ev.id, ev.sampleRate);
				break;
			case "tts_done":
				this.#onTtsEnd(ev.id, ev.cancelled ? "cancelled" : "done");
				break;
			case "tts_error":
				this.#showError(`Speech failed: ${ev.message}`);
				this.#onTtsEnd(ev.id, "failed");
				break;
			case "talking":
				if (ev.participant !== this.#meId) {
					if (ev.on) this.#remoteTalkers.add(ev.participant);
					else this.#remoteTalkers.delete(ev.participant);
				}
				break;
			case "speech_start":
				clearTimeout(this.#followUpIdleTimer);
				this.#userSpeaking = true;
				this.#interruption.speechStart();
				break;
			case "speech_end":
				this.#userSpeaking = false;
				this.#interruption.speechEnd();
				this.#armTurnExpiryTimer();
				if (this.#inFollowUpWindow && !this.#muted) this.#armFollowUpIdleTimer();
				break;
			case "interim":
				this.#interruption.interim(ev.text);
				break;
			case "error":
				if (ev.id !== undefined) {
					this.#onTtsEnd(ev.id, "failed");
				} else if (ev.code !== "mic_rate") {
					const flushed = this.#interruption.error();
					if (!this.#interruption.hasOpenTurns) clearTimeout(this.#turnExpiryTimer);
					if (flushed.text) {
						this.#inFollowUpWindow = false;
						this.#deliverUtterance(flushed.text, flushed.stopped);
					}
				}
				if (ev.code !== "mic_rate") this.#showError(ev.message);
				break;
			case "final": {
				const finalized = this.#interruption.final(ev.text.trim());
				if (!this.#interruption.hasOpenTurns) clearTimeout(this.#turnExpiryTimer);
				if (finalized.text) {
					this.#inFollowUpWindow = false;
					this.#deliverUtterance(finalized.text, finalized.stopped);
				} else if (this.#inFollowUpWindow && !this.#muted) {
					this.#armFollowUpIdleTimer();
				}
				break;
			}
			default:
				break;
		}
		this.#refreshPhase();
	}

	#armTurnExpiryTimer(): void {
		clearTimeout(this.#turnExpiryTimer);
		if (!this.#interruption.hasOpenTurns) return;
		this.#turnExpiryTimer = setTimeout(() => {
			if (!this.#running) return;
			const flushed = this.#interruption.tick();
			if (flushed.text) {
				this.#inFollowUpWindow = false;
				this.#deliverUtterance(flushed.text, flushed.stopped);
			}
			if (this.#interruption.hasOpenTurns) this.#armTurnExpiryTimer();
			this.#refreshPhase();
		}, ENDED_TURN_TIMEOUT_MS + 50);
	}

	#deliverUtterance(text: string, alreadyStopped: boolean, allowReaction = true): void {
		this.#showHeard(text);
		if (isStopCommand(text) && (alreadyStopped || this.#busy || this.#isSpeaking())) {
			this.#silenceCurrentAnswers("stop command");
			if (this.#autoMuteAfterUtterance) this.setMuted(true);
			if (!alreadyStopped && this.#busy) {
				const chat = this.#getChat();
				if (chat) {
					this.#transcripts.stopping(
						chat.stop().catch((err: unknown) => {
							this.#showError(`Stop failed: ${errorText(err)}`);
							return { restored: [] };
						}),
					);
				}
			}
			return;
		}
		const chat = this.#getChat();
		const msg = voiceMessage(text, chat?.chatMode ?? false, chat?.agentName);
		if (this.#isSpeaking()) this.#silenceCurrentAnswers("new utterance");
		this.#transcripts.push(msg.text, msg.interrupts && !alreadyStopped);
		if (this.#autoMuteAfterUtterance) this.setMuted(true);
		if (allowReaction && this.#isProducer() && this.#speechOutputEnabled && typeof AudioContext !== "undefined") {
			if (this.#getSettings().instantReactions === true) {
				void this.#playInstantClip(classifyKidIntent(text));
			} else {
				const ctx = this.#playback.context();
				void ctx
					.resume()
					.catch(() => {})
					.then(() => {
						if (this.#speechOutputEnabled) playVoiceChime(ctx, "ack");
					});
			}
		}
	}

	#processMicSamples(samples: Float32Array, sampleRate: number): void {
		if (this.#muted) return;
		const ws = this.#socket;
		if (!this.#running || ws?.readyState !== WebSocket.OPEN) return;
		if (!this.#sentVoiceConfigSig) this.#ensureVoiceConfig();

		const pcm16 = this.#resampler.push(samples, sampleRate);
		const expired = this.#interruption.tick();
		if (expired.text) {
			this.#inFollowUpWindow = false;
			this.#deliverUtterance(expired.text, expired.stopped);
		}
		const detPhase: BargeInPhase = bargeInPhase({
			hearing: this.#userSpeaking || this.#bargeIn.isStreaming(),
			playing: this.#playback.speaking,
		});
		const obs = this.#bargeIn.observeMic(samples, sampleRate, pcm16, detPhase, this.#playback.speaking);
		if (obs.triggered) {
			this.#interruption.trigger();
			this.#ignoreMicUntil = 0;
			const preroll = obs.preroll ?? new Int16Array();
			for (let pos = 0; pos < preroll.length; pos += MAX_MIC_CHUNK_SAMPLES) {
				if (ws.bufferedAmount > MAX_WS_BUFFERED_BYTES) break;
				ws.send(preroll.slice(pos, Math.min(preroll.length, pos + MAX_MIC_CHUNK_SAMPLES)));
			}
			this.#refreshPhase();
			return;
		}
		if (
			this.#bargeIn.isStreaming() ||
			(Date.now() >= this.#ignoreMicUntil && this.#bargeIn.shouldStreamMicNormally(detPhase))
		) {
			if (ws.bufferedAmount <= MAX_WS_BUFFERED_BYTES) {
				ws.send(pcm16 as Int16Array<ArrayBuffer>);
			}
		}
	}

	#onConversationUpdate(view: ConversationView | null): void {
		if (!this.#running || !view) return;
		const live = view.docs["pi.live"] as
			| { readonly run?: unknown; readonly tools?: readonly { readonly result?: unknown }[] }
			| undefined;
		this.#busy = Boolean(live?.run);
		this.#working = (live?.tools ?? []).some((tool) => tool.result === undefined);

		if (!this.#baseline) this.#baseline = captureBaseline(view);
		if (!this.#isProducer()) {
			this.#refreshPhase();
			return;
		}

		const current = responses(view);
		const presentKeys = new Set(current.map((a) => a.key));
		for (const [staleKey, staleEntry] of [...this.#chunkers]) {
			if (presentKeys.has(staleKey)) continue;
			const staleNorm = normalizeDedupText(staleEntry.lastText);
			// If a streaming reply committed under a drifted timestamp, migrate its chunker instead of dropping tail or repeating.
			const migrated = current.find(
				(a) =>
					!this.#chunkers.has(a.key) &&
					!this.#skipAnswers.has(a.key) &&
					staleNorm.length > 0 &&
					normalizeDedupText(a.text).startsWith(staleNorm),
			);
			this.#chunkers.delete(staleKey);
			const prevCounter = this.#sentenceCounters.get(staleKey);
			this.#sentenceCounters.delete(staleKey);
			const prevDisplayed = this.#displayedReplyByKey.get(staleKey);
			if (prevDisplayed !== undefined) this.#displayedReplyByKey.delete(staleKey);
			if (migrated) {
				this.#chunkers.set(migrated.key, staleEntry);
				if (prevCounter !== undefined) this.#sentenceCounters.set(migrated.key, prevCounter);
				if (prevDisplayed !== undefined) setBounded(this.#displayedReplyByKey, migrated.key, prevDisplayed);
			}
		}

		for (const ans of current) {
			const isPreExisting =
				ans.key === this.#baseline.liveKey || (ans.entry !== undefined && ans.entry <= this.#baseline.maxEntryId);
			if (isPreExisting) {
				addBounded(this.#skipAnswers, ans.key);
				continue;
			}
			if (!this.#displaySkipped.has(ans.key) && !this.#skipAnswers.has(ans.key) && ans.text.trim()) {
				const clean = stripMarkdownForDisplay(ans.text);
				if (clean) {
					const nextReply = clean.length > 340 ? `…${clean.slice(-337)}` : clean;
					if (this.#displayedReplyByKey.get(ans.key) !== nextReply) {
						setBounded(this.#displayedReplyByKey, ans.key, nextReply);
						this.lastReplyText = nextReply;
						this.#clearHeard();
					}
				}
			}
			if (this.#skipAnswers.has(ans.key)) continue;
			const dedupKey = normalizeDedupText(ans.text);
			if ((ans.done || ans.closed) && !this.#chunkers.has(ans.key) && this.#wasRecentlySpoken(dedupKey)) {
				addBounded(this.#skipAnswers, ans.key);
				continue;
			}

			let entry = this.#chunkers.get(ans.key);
			if (!entry) {
				const cfg = this.#getSettings();
				entry = { chunker: new SpeechChunker(cfg.language, cfg.responseSpeed ?? "sentence"), lastText: "" };
				this.#chunkers.set(ans.key, entry);
			}
			const emitted = entry.chunker.push(ans.text, ans.done || ans.closed);
			entry.lastText = ans.text;
			for (const sentence of emitted) {
				this.#queueSentence(ans.key, sentence);
			}
			if (ans.done || ans.closed) {
				if (dedupKey) this.#rememberSpokenText(dedupKey);
				this.#chunkers.delete(ans.key);
				this.#sentenceCounters.delete(ans.key);
				addBounded(this.#skipAnswers, ans.key);
			}
		}

		if (!this.#busy && this.#chunkers.size > 0) {
			for (const [key, entry] of this.#chunkers) {
				const matched = current.find((a) => a.key === key);
				const text = matched?.text ?? entry.lastText;
				if (text) {
					for (const tail of entry.chunker.flush(text)) this.#queueSentence(key, tail);
					const dedupKey = normalizeDedupText(text);
					if (dedupKey) this.#rememberSpokenText(dedupKey);
				}
				this.#chunkers.delete(key);
				this.#sentenceCounters.delete(key);
			}
		}

		this.#finishPlaybackIfIdle();
		this.#refreshPhase();
	}

	#queueSentence(answerKey: string, text: string): void {
		if (!this.#running || !this.#speechOutputEnabled || !this.#isLeaderTab) return;
		if (this.#textOnly || this.#permanentlyClosed) return;
		const idx = this.#sentenceCounters.get(answerKey) ?? 0;
		this.#sentenceCounters.set(answerKey, idx + 1);
		const id = `${answerKey}-${idx}`;
		const state = this.#socket?.readyState;
		if (state !== undefined && state !== WebSocket.OPEN && state !== WebSocket.CONNECTING) return;

		while (this.#queuedSentences.length >= MAX_QUEUED_SENTENCES) {
			const dropped = this.#queuedSentences.shift();
			if (dropped) this.#sentenceLabels.delete(dropped.id);
		}
		this.#queuedSentences.push({ id, text });
		this.#sentenceLabels.set(id, text);
		this.#lastSpokenEndedWithQuestion = /[?？]\s*["'»”)」』）]*$/.test(text.trim());
		if (state === WebSocket.OPEN) {
			this.#dispatchQueuedSentences();
		}
		this.#refreshPhase();
	}

	#dispatchQueuedSentences(): void {
		if (this.#socket?.readyState !== WebSocket.OPEN) return;
		const cfg = this.#getSettings();
		const robotName = this.#getChat()?.agentName;
		while (this.#inflightTts.size < MAX_INFLIGHT_SENTENCES) {
			const next = this.#queuedSentences.shift();
			if (!next) return;
			this.#ensureVoiceConfig();
			this.#trackInflight(next.id);
			const ttsText = normalizeForTts(next.text, {
				language: cfg.language,
				robotName,
				spokenRobotName: cfg.spokenRobotName,
				dictionary: cfg.ttsDictionary,
			});
			this.#sendCommand({ type: "speak", id: next.id, text: ttsText });
		}
	}

	#trackInflight(id: string): void {
		if (this.#inflightTts.has(id)) return;
		this.#inflightTts.set(
			id,
			setTimeout(() => {
				if (this.#inflightTts.has(id)) this.#onTtsEnd(id, "failed");
			}, SPEAK_TIMEOUT_MS),
		);
	}

	#onTtsStart(id: string, sampleRate: number): void {
		if (!this.#speechOutputEnabled || !this.#isLeaderTab || this.#isUtteranceSilenced(id)) return;
		clearTimeout(this.#fillerTimer);
		this.#clearHeard();
		this.#trackInflight(id);
		this.#utteranceRates.set(id, sampleRate);
		this.saying = this.#sentenceLabels.get(id) ?? this.saying;
		if (this.#playback.speaking) this.#playback.keepStreamOpen();
		else this.#playback.startPcmStream(sampleRate);
		this.#refreshPhase();
	}

	#onTtsEnd(id: string, _status: "done" | "cancelled" | "failed"): void {
		clearTimeout(this.#inflightTts.get(id));
		if (!this.#inflightTts.delete(id)) return;
		this.#utteranceRates.delete(id);
		this.#sentenceLabels.delete(id);
		if (this.#socket?.readyState === WebSocket.OPEN) this.#dispatchQueuedSentences();
		this.#finishPlaybackIfIdle();
		this.#refreshPhase();
	}

	#finishPlaybackIfIdle(): void {
		if (
			this.#inflightTts.size > 0 ||
			this.#queuedSentences.length > 0 ||
			(this.#chunkers.size > 0 && !this.#working) ||
			!this.#playback.speaking
		) {
			return;
		}
		void this.#playback.finishPcmStream();
	}

	#silenceCurrentAnswers(reason: string, forBargeIn = false): void {
		for (const key of this.#chunkers.keys()) {
			addBounded(this.#skipAnswers, key);
			addBounded(this.#silencedAnswers, key);
		}
		this.#chunkers.clear();
		this.#sentenceCounters.clear();
		const view = this.#readView();
		for (const ans of view ? responses(view) : []) {
			addBounded(this.#skipAnswers, ans.key);
			addBounded(this.#silencedAnswers, ans.key);
		}
		for (const id of this.#inflightTts.keys()) {
			const dash = id.lastIndexOf("-");
			if (dash > 0) addBounded(this.#silencedAnswers, id.slice(0, dash));
		}
		this.#cancelAllSpeech(reason, forBargeIn);
	}

	#cancelAllSpeech(reason: string, forBargeIn = false, notifyRoom = true): void {
		clearTimeout(this.#fillerTimer);
		clearTimeout(this.#followUpOpenTimer);
		clearTimeout(this.#followUpIdleTimer);
		this.#fillerSeq += 1;
		this.#lastSpokenEndedWithQuestion = false;
		this.#inFollowUpWindow = false;
		if (notifyRoom && this.#isProducer() && this.#inflightTts.size > 0) {
			this.#sendCommand({ type: "cancel" });
		}
		for (const timer of this.#inflightTts.values()) clearTimeout(timer);
		this.#inflightTts.clear();
		this.#queuedSentences.length = 0;
		this.#utteranceRates.clear();
		this.#sentenceLabels.clear();
		if (forBargeIn) this.#playback.cancelSpeechForBargeIn();
		else this.#playback.cancelSpeech(reason);
	}

	async #playInstantClip(category: InstantCategory): Promise<void> {
		if (
			!this.#running ||
			!this.#instant ||
			!this.#speechOutputEnabled ||
			this.#getSettings().instantReactions !== true
		) {
			return;
		}
		const seq = ++this.#fillerSeq;
		const ctx = this.#playback.context();
		if (ctx.state !== "running") await ctx.resume().catch(() => {});
		if (!this.#running || seq !== this.#fillerSeq || !this.#speechOutputEnabled) return;
		const clip = await this.#instant.pick(category, ctx);
		if (
			!clip ||
			!this.#running ||
			seq !== this.#fillerSeq ||
			!this.#speechOutputEnabled ||
			this.#inflightTts.size > 0
		) {
			return;
		}

		this.saying = clip.phrase.text;
		this.#playback.playInstantFiller(clip.buffer);
		this.#refreshPhase();
		clearTimeout(this.#fillerTimer);
		this.#fillerTimer = setTimeout(
			() => {
				if (!this.#running || seq !== this.#fillerSeq) return;
				if (this.#inflightTts.size === 0 && this.#queuedSentences.length === 0 && this.#playback.speaking) {
					void this.#playback.finishPcmStream();
				}
				this.#refreshPhase();
			},
			Math.round(clip.buffer.duration * 1000) + 1200,
		);
	}

	#scheduleFollowUpWindow(): void {
		if (!this.#micStream || !this.#speechOutputEnabled || this.#playing) return;
		clearTimeout(this.#followUpOpenTimer);
		clearTimeout(this.#followUpIdleTimer);
		this.#followUpOpenTimer = setTimeout(() => {
			if (
				!this.#running ||
				this.#playing ||
				!this.#micStream ||
				!this.#speechOutputEnabled ||
				!this.#muted ||
				this.#isSpeaking() ||
				this.#busy
			) {
				return;
			}
			this.playListenChime();
			this.#ignoreMicUntil = Date.now() + CHIME_MIC_GUARD_MS;
			this.#inFollowUpWindow = true;
			this.setMuted(false);
			this.#armFollowUpIdleTimer();
		}, FOLLOW_UP_OPEN_MS);
	}

	#armFollowUpIdleTimer(): void {
		clearTimeout(this.#followUpIdleTimer);
		this.#followUpIdleTimer = setTimeout(() => {
			if (this.#running && !this.#muted && !this.#userSpeaking && !this.#isSpeaking()) {
				this.#inFollowUpWindow = false;
				this.setMuted(true);
			}
		}, FOLLOW_UP_IDLE_MS);
	}

	async #openMicStream(echoCancellation: boolean): Promise<MediaStream> {
		const constraints = buildMicConstraints(echoCancellation);
		const stream = await navigator.mediaDevices.getUserMedia({ audio: constraints, video: false });
		const [track] = stream.getAudioTracks();
		await track?.applyConstraints(constraints).catch(() => {});
		return stream;
	}

	#syncOutputEchoCancellation(): void {
		this.#reopenQueue = this.#reopenQueue
			.then(async () => {
				let wantAec = true;
				try {
					wantAec = echoCancellationFor(await navigator.mediaDevices.enumerateDevices());
				} catch {
					wantAec = true;
				}
				const ctx = this.#micCtx;
				const proc = this.#micProc;
				if (!this.#running || !ctx || !proc || wantAec === this.#echoCancellation) return;
				let nextStream: MediaStream;
				try {
					nextStream = await this.#openMicStream(wantAec);
				} catch {
					return;
				}
				if (!this.#running || this.#micCtx !== ctx || this.#micProc !== proc) {
					for (const t of nextStream.getTracks()) t.stop();
					return;
				}
				let src: MediaStreamAudioSourceNode;
				try {
					src = ctx.createMediaStreamSource(nextStream);
					src.connect(proc);
				} catch {
					for (const t of nextStream.getTracks()) t.stop();
					return;
				}
				for (const t of nextStream.getAudioTracks()) t.enabled = !this.#muted;
				this.#micSource?.disconnect();
				for (const t of this.#micStream?.getTracks() ?? []) t.stop();
				this.#micSource = src;
				this.#micStream = nextStream;
				this.#echoCancellation = wantAec;
			})
			.catch(() => {});
	}

	#verifyAudioContext(ctx: AudioContext | undefined): void {
		if (!ctx || !this.#running) return;
		if (isContextRunning(ctx)) {
			if (!this.audioBlocked) return;
			const pb = this.#playback.existingContext;
			if (this.#micCtx && !isContextRunning(this.#micCtx)) return;
			if (pb && !isContextRunning(pb)) return;
			this.audioBlocked = false;
			this.#clearError();
			this.#refreshPhase();
			return;
		}
		void this.#tryResumeContext(ctx).then((ok) => {
			if (!ok && this.#running) this.#markAudioBlocked();
		});
	}

	async #tryResumeContext(ctx: AudioContext): Promise<boolean> {
		if (isContextRunning(ctx)) return true;
		let timer: ReturnType<typeof setTimeout> | undefined;
		await Promise.race([
			ctx.resume().catch(() => {}),
			new Promise<void>((resolve) => {
				timer = setTimeout(resolve, RESUME_TIMEOUT_MS);
			}),
		]);
		clearTimeout(timer);
		return isContextRunning(ctx);
	}

	#markAudioBlocked(): void {
		this.#cancelAllSpeech("audio blocked");
		this.audioBlocked = true;
		this.#showError("Audio is blocked: tap anywhere", true);
	}

	#wasRecentlySpoken(normalized: string): boolean {
		if (!normalized) return false;
		const ts = this.#spokenTexts.get(normalized);
		if (ts === undefined) return false;
		if (Date.now() - ts <= SPOKEN_DEDUP_WINDOW_MS) return true;
		this.#spokenTexts.delete(normalized);
		return false;
	}

	#rememberSpokenText(normalized: string): void {
		if (!normalized) return;
		const now = Date.now();
		this.#spokenTexts.delete(normalized);
		this.#spokenTexts.set(normalized, now);
		for (const [key, ts] of this.#spokenTexts) {
			if (now - ts > SPOKEN_DEDUP_WINDOW_MS || this.#spokenTexts.size > 32) {
				this.#spokenTexts.delete(key);
			} else {
				break;
			}
		}
	}

	#isUtteranceSilenced(id: string): boolean {
		const dash = id.lastIndexOf("-");
		return dash > 0 && this.#silencedAnswers.has(id.slice(0, dash));
	}

	#isSpeaking(): boolean {
		return this.#playback.speaking || this.#inflightTts.size > 0 || this.#queuedSentences.length > 0;
	}

	#readView(): ConversationView | null {
		try {
			return this.#getChat()?.view.value ?? null;
		} catch {
			return null;
		}
	}

	#recentAnswerTexts(): string[] {
		const view = this.#readView();
		return view
			? responses(view)
					.slice(-2)
					.map((a) => a.text)
			: [];
	}

	#clearHeard(): void {
		clearTimeout(this.#heardTimer);
		this.#heardTimer = undefined;
		this.heard = undefined;
	}

	#showHeard(text: string): void {
		this.heard = text;
		clearTimeout(this.#heardTimer);
		this.#heardTimer = setTimeout(() => {
			this.#heardTimer = undefined;
			this.heard = undefined;
			this.#refreshPhase();
		}, HEARD_DISPLAY_MS);
	}

	#showError(message: string, sticky = false): void {
		this.error = message;
		clearTimeout(this.#errorTimer);
		if (!sticky) {
			this.#errorTimer = setTimeout(() => {
				if (this.error !== message) return;
				this.error = undefined;
				this.#refreshPhase();
			}, ERROR_DISPLAY_MS);
		}
		this.#refreshPhase();
	}

	#clearError(): void {
		if (this.audioBlocked) return;
		clearTimeout(this.#errorTimer);
		this.error = undefined;
	}

	#refreshPhase(): void {
		if (!this.#running) return;
		const typingOnly = this.#textOnly || (!this.#speechOutputEnabled && this.#muted && !this.#socket);
		const next: VoicePhase = this.#permanentlyClosed
			? "error"
			: this.#playback.speaking
				? "speaking"
				: this.#userSpeaking
					? "hearing"
					: this.#inflightTts.size > 0
						? "preparing"
						: this.#remoteTalkers.size > 0
							? "talking"
							: this.#busy
								? this.#working
									? "working"
									: "thinking"
								: !typingOnly && this.#socket?.readyState !== WebSocket.OPEN
									? "connecting"
									: "listening";

		if (
			next !== "hearing" &&
			!this.#userSpeaking &&
			!this.#interruption.pending &&
			!this.#interruption.hasOpenTurns
		) {
			this.#bargeIn.resetStreaming();
		}
		this.#setPhase(next);
	}

	#setPhase(next: VoicePhase): void {
		this.phase = next;
		if (next !== "speaking" && next !== "preparing") this.saying = undefined;
		this.#notify();
	}

	#debug(message: string): void {
		if ((globalThis as { __ARCADE_VOICE_DEBUG__?: boolean }).__ARCADE_VOICE_DEBUG__) {
			console.debug(`[arcade-voice] ${message}`);
		}
	}
}
