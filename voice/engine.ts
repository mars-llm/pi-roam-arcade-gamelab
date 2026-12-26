// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Marsmensch <928334+Marsmensch@users.noreply.github.com>
// Voice mode in the browser: one voice room per lab conversation (bridged to the speech service's /room).
// The microphone streams to the room so finished utterances become messages in the conversation, while the owner's
// browser streams new agent answers sentence-by-sentence with instant pre-cached reactions, acoustic barge-in
// detection, question follow-up listening windows, and ordered transcript delivery across reconnects.

import { type Watchable, withAbortSignal } from "@earendil-works/pi-roam/v1";
import type { Action, ConversationView } from "@earendil-works/pi-roam/v1/web";
import type { TtsPronunciationRule } from "../contract.ts";
import { responses } from "./answers.ts";
import { BargeInDetector, type BargeInPhase, Pcm16kResampler } from "./barge-in.ts";
import { type InstantVoiceCache, playVoiceChime } from "./instant-cache.ts";
import { classifyKidIntent, type InstantCategory } from "./instant-phrases.ts";
import { Interruption } from "./interruption.ts";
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

/**
 * `preparing`: an answer's speech is asked for and nothing plays yet; `speaking`: the speech stream is open;
 * `talking`: someone else in the room is talking.
 */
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

/** Where the voice room is: a single-use address of the lab's room, asked for at each connect. */
export type VoiceRoom = { address: () => Promise<string> };

/**
 * Calls `listener` with `watchable`'s value now and at each change, until the answer is called; the watch made through
 * `run`, its refusal told to `refused` in its words (unless the answer was called first).
 */
function follow<T>(
	watchable: Watchable<T>,
	run: Action["overlap"],
	listener: (value: T) => void,
	refused: (why: string) => void,
): () => void {
	const ended = new AbortController();
	void run((ctx) => watchable.watch(withAbortSignal(ended.signal, ctx))).then((watched) => {
		if (ended.signal.aborted) return;
		if (watched.kind === "failed") return refused(watched.error);
		listener(watched.value.value);
		watched.value.start(async (call) => {
			if (call.kind === "value") listener(call.value);
		});
	});
	return () => ended.abort();
}

/**
 * What voice mode needs of the conversation: its view, and sending (with a request ID kept across retries, so the
 * server admits a message once) and stopping as the owner.
 */
export type VoiceChat = {
	readonly view: Watchable<ConversationView | null>;
	/** Chat mode is on: people talk with each other, Pi answers when addressed (`voiceMessage`). */
	readonly chatMode: boolean;
	/** What people call the agent ("Pi" unless the owner renamed it): "Claude, …" addresses it by voice. */
	readonly agentName: string;
	/** The page's `overlap` (`useAction`'s), through which the engine follows `view`. */
	readonly run: Action["overlap"];
	send(text: string, requestId: string): Promise<unknown>;
	/** Aborts the run (as the Stop button); the caller's queued inputs come back as text. */
	stop(): Promise<{ readonly restored: readonly string[] }>;
};

/** The engine and voice of the speech service, speed, language, and optional TTS pronunciation rules. */
export type VoiceSettings = {
	engine: string;
	voice: string;
	speed: number;
	language?: string;
	spokenRobotName?: string;
	ttsDictionary?: readonly TtsPronunciationRule[];
};

const targetSttSampleRate = 16000;
/** The room's largest microphone frame: 16000 bytes of PCM16. */
const MAX_MIC_SAMPLES = 8000;
type ExtendedMicAudioConstraints = MediaTrackConstraints & { latency?: ConstrainDouble };
/** Microphone constraints; echo cancellation turns off automatically for headphones (`echoCancellationFor`). */
const micAudioConstraints = (echoCancellation: boolean): ExtendedMicAudioConstraints => ({
	echoCancellation: { ideal: echoCancellation },
	noiseSuppression: { ideal: false },
	autoGainControl: { ideal: false },
	channelCount: { ideal: 1 },
	sampleRate: { ideal: 48000 },
	latency: { ideal: 0.02 },
});
/** How often the microphone's levels go to the voice log: while the agent's speech plays, and while someone speaks. */
const LEVELS_MS = 1000;
/** How often while nothing louder than the floor is heard and nothing plays. */
const QUIET_LEVELS_MS = 10_000;
/** A sentence whose speech has not ended this long after it was asked for is given up (the room queues them). */
const SPEAK_TIMEOUT_MS = 120_000;
/**
 * How many of the owner's sentences wait in the room at a time; the rest wait here. The room refuses more than 32
 * pending, and an answer committed at once can bring more: each refused sentence was a gap in the speech.
 */
const MAX_IN_ROOM = 8;
/** How long `AudioContext.resume()` may take before the audio counts as blocked (it stays pending without a gesture). */
const RESUME_WAIT_MS = 1500;
/** How long the last transcript and a passing error stay visible. */
const HEARD_MS = 5000;
const ERROR_MS = 8000;
/** Close codes that indicate permanent auth/policy rejection (do not retry infinitely). */
const PERMANENT_CLOSE_CODES = new Set([1008, 4401, 4403]);
/** Max queued bytes on client WebSocket before dropping outgoing mic audio frames. */
const MAX_CLIENT_BUFFERED_BYTES = 64 * 1024;
/** The bridge's close code when the lab's speech service has no token (`voice.ts`), and how often it is asked again. */
const UNSET_CODE = 1013;
const UNSET_RETRY_MS = 10_000;
/** How many answer keys `#skip` and `#silenced` keep: older answers are below the baseline or done anyway. */
const KEPT_ANSWERS = 200;

/** Adds `key` to `set`, dropping the oldest beyond KEPT_ANSWERS (a Set keeps insertion order). */
function remember(set: Set<string>, key: string): void {
	set.delete(key);
	set.add(key);
	for (const old of set) {
		if (set.size <= KEPT_ANSWERS) break;
		set.delete(old);
	}
}

/** A function, so that TypeScript does not keep a state narrowed across an `await`. */
const isRunning = (context: AudioContext): boolean => context.state === "running";

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** What was there when voice mode started (never read): answers up to this entry, and the one streaming then. */
type Baseline = { entry: number; live: string | undefined };

function baselineOf(view: ConversationView): Baseline {
	let entry = -1;
	for (const record of view.entries) entry = Math.max(entry, record.id);
	return { entry, live: responses(view).find((answer) => !answer.done)?.key };
}

export class VoiceEngine {
	phase: VoicePhase = "off";
	error: string | undefined;
	/** The last transcript, for a few seconds after it arrived. */
	heard: string | undefined;
	/** The sentence the robot says now (the lab: shown under its face while it is spoken). */
	saying: string | undefined;
	/** The robot's latest answer text (shown in `.said` in quiet/typing mode when speech output is muted). */
	lastReplyText: string | undefined;
	/** The browser holds the audio back (a suspended AudioContext): a tap on the orb calls `unblock()`. */
	audioBlocked = false;

	readonly #chat: () => VoiceChat | undefined;
	readonly #settings: () => VoiceSettings;
	readonly #onChange: () => void;
	readonly #room: VoiceRoom;
	readonly #producer: () => boolean;
	readonly #instant: InstantVoiceCache | undefined;
	#fillerTimer: ReturnType<typeof setTimeout> | undefined;
	#fillerSeq = 0;
	#lastSpokenEndedWithQuestion = false;
	#inFollowUpWindow = false;
	#followUpReopenTimer: ReturnType<typeof setTimeout> | undefined;
	#followUpIdleTimer: ReturnType<typeof setTimeout> | undefined;
	#speechOutputEnabled = true;
	#textOnly = false;
	#playing = false;
	#running = false;
	#starting: Promise<void> | undefined;
	#reconnectDelayMs = 2000;
	#connectSeq = 0;
	#micStream: MediaStream | undefined;
	/** Whether the microphone runs with the browser's echo canceller (off while the output is headphones). */
	#echoCancellation = true;
	/** The microphone being reopened for another output, so device changes reopen it one after another. */
	#reopening: Promise<void> = Promise.resolve();
	/** When the microphone's levels were last taken, and last logged while quiet. */
	#levelsTaken = 0;
	#quietLogged = 0;
	#micAudioContext: AudioContext | undefined;
	#micSource: MediaStreamAudioSourceNode | undefined;
	#micProcessor: ScriptProcessorNode | undefined;
	#socket: WebSocket | undefined;
	#reconnect: ReturnType<typeof setTimeout> | undefined;
	#wakeLock: WakeLockSentinel | undefined;
	/** The view subscribed to, and how to end the subscription. */
	#view: Watchable<ConversationView | null> | undefined;
	#unsubscribe: (() => void) | undefined;
	#heardTimer: ReturnType<typeof setTimeout> | undefined;
	#errorTimer: ReturnType<typeof setTimeout> | undefined;
	readonly #bargeInDetector = new BargeInDetector(targetSttSampleRate);
	readonly #resampler = new Pcm16kResampler();
	readonly #interruption = new Interruption({
		state: () => {
			const chat = this.#chat();
			return {
				busy: this.#busy,
				speaking: this.#speaking(),
				chatMode: chat?.chatMode ?? false,
				agentName: chat?.agentName,
				said: () => this.#recentAnswers(),
			};
		},
		cutSpeech: () => this.#muteCurrent("barge-in", true),
		stopRun: () => {
			const chat = this.#chat();
			if (chat) this.#transcripts.stopping(chat.stop());
		},
		dropStream: () => {
			this.#bargeInDetector.resetStreaming();
			this.#send({ type: "reset" });
			this.#update();
		},
		log: (message) => this.#log(message),
	});
	/** Timestamp until which microphone input is ignored after playback stops. */
	#ignoreMicUntil = 0;
	#busy = false;
	/** A tool runs now (`pi.live`'s tool round): the face works. */
	#working = false;
	/** Each sentence asked for, by its utterance id, until it was said. */
	readonly #sentences = new Map<string, string>();
	#userSpeaking = false;
	/** Answers never to read: those present when voice mode started, finished ones, and those talked over. */
	readonly #skip = new Set<string>();
	/** Answers cleared from quiet-mode display text so stale replies never overwrite `lastReplyText`. */
	readonly #displaySkipped = new Set<string>();
	readonly #chunkers = new Map<string, SpeechChunker>();
	/** Taken from the view when voice mode starts, or from its first view when it had none then. */
	#baseline: Baseline | undefined;
	/** Utterances asked for (the owner's) or started in the room, and not ended, with their give-up timers. */
	readonly #outstanding = new Map<string, ReturnType<typeof setTimeout>>();
	/** The owner's sentences not yet sent to the room (MAX_IN_ROOM are there), in order. */
	readonly #unsent: { id: string; text: string }[] = [];
	/** Each utterance's sample rate, from its `tts_start`. */
	readonly #rates = new Map<string, number>();
	/** Answers (by key) whose speech this browser no longer plays: talked over, tapped, superseded. */
	readonly #silenced = new Set<string>();
	/** The next sentence number per answer (the owner's utterance IDs). */
	readonly #sentenceIndex = new Map<string, number>();
	/** The room's people, and who of them is talking now. */
	readonly #members = new Map<string, RoomMember>();
	readonly #talking = new Set<string>();
	#me: string | undefined;
	/** The microphone is muted (each start begins unmuted). */
	#muted = false;
	/** When true (tap-to-talk), mute the mic automatically after each delivered utterance. */
	#autoMuteAfterUtterance = false;
	/** This person's pause before an utterance ends (seconds), sent to the room. */
	#pause: number | undefined;
	readonly #playback = new SpeechPlayback({
		log: (message) => this.#log(message),
		setMicInputBlockedUntil: (time) => {
			this.#ignoreMicUntil = time;
		},
		onSpeakingChange: (speaking) => {
			this.#update();
			if (!speaking) {
				const shouldFollowUp =
					this.#running &&
					!this.#playing &&
					this.#micStream !== undefined &&
					this.#speechOutputEnabled &&
					this.#autoMuteAfterUtterance &&
					this.#muted &&
					this.#lastSpokenEndedWithQuestion &&
					this.#outstanding.size === 0 &&
					this.#unsent.length === 0;
				// Always clear question flag so speaker-only or interrupted questions never fire unexpectedly later.
				this.#lastSpokenEndedWithQuestion = false;
				if (shouldFollowUp) this.#scheduleQuestionFollowUp();
			}
		},
		onPlaybackAudio: (samples, sampleRate) => this.#bargeInDetector.handlePlaybackAudio(samples, sampleRate),
		onStalled: (context) => {
			this.#log(`speech stalled: ${this.#describe(context)}`);
			this.#lastSpokenEndedWithQuestion = false;
			if (this.#running) this.#blockAudio();
		},
		onContextState: (context) => {
			this.#log(`playback context ${this.#describe(context)}`);
			if (this.#running && context.state === "running" && this.audioBlocked) {
				this.audioBlocked = false;
				this.#clearError();
				this.#update();
			}
		},
	});
	readonly #transcripts = new PendingTranscripts({
		target: () => this.#chat(),
		busy: () => this.#busy,
		log: (message) => this.#log(message),
		onError: (message) => this.#report(message),
		onChange: () => this.#update(),
	});
	readonly #onDevices = (): void => {
		void this.#logDevices();
		this.#followOutput();
	};

	/**
	 * `chat` is asked for the conversation's current reference each time (it is replaced after a server restart).
	 * `producer`: this browser has the answers read aloud and sets the room's voice (the owner's); everyone else only
	 * hears them.
	 */
	constructor(
		room: VoiceRoom,
		chat: () => VoiceChat | undefined,
		settings: () => VoiceSettings,
		onChange: () => void,
		producer: () => boolean,
		instant?: InstantVoiceCache,
	) {
		this.#room = room;
		this.#chat = chat;
		this.#settings = settings;
		this.#onChange = onChange;
		this.#producer = producer;
		this.#instant = instant;
	}

	/** Whether spoken audio output (instant reactions + live TTS) is enabled for this child. */
	get speechOutputEnabled(): boolean {
		return this.#speechOutputEnabled;
	}

	/** Enables or disables spoken robot audio output (quiet typing mode silences all playback & TTS synthesis). */
	setSpeechOutputEnabled(enabled: boolean): void {
		if (enabled === this.#speechOutputEnabled) return;
		this.#speechOutputEnabled = enabled;
		this.#log(`speech output ${enabled ? "enabled" : "disabled"}`);
		if (!enabled) {
			// Silence audio WITHOUT adding ongoing answers to `#skip` so `lastReplyText` keeps streaming live in quiet mode!
			for (const key of this.#chunkers.keys()) remember(this.#silenced, key);
			for (const id of this.#outstanding.keys()) {
				const dash = id.lastIndexOf("-");
				if (dash > 0) remember(this.#silenced, id.slice(0, dash));
			}
			this.#cancelSpeech("speech output disabled");
			this.#inFollowUpWindow = false;
			this.#lastSpokenEndedWithQuestion = false;
		}
		this.#update();
	}

	/** Tells the engine whether a full-screen game is currently open (mutes mic & suppresses auto-reopen). */
	setPlaying(playing: boolean): void {
		if (playing === this.#playing) return;
		this.#playing = playing;
		if (playing) {
			clearTimeout(this.#followUpReopenTimer);
			clearTimeout(this.#followUpIdleTimer);
			this.#inFollowUpWindow = false;
			this.#lastSpokenEndedWithQuestion = false;
			if (!this.#muted) this.setMuted(true);
		}
	}

	/** Plays the listen chime, briefly gates mic input so the chime doesn't trigger STT, then unmutes. */
	unmuteWithChime(): void {
		if (!this.#running || this.#micStream === undefined) return;
		this.playListenChime();
		this.#ignoreMicUntil = Date.now() + 260;
		this.setMuted(false);
	}

	/** Clears stale displayed reply text (and optionally echoes what the child just typed). */
	clearReplyText(echoUserText?: string): void {
		const view = this.#currentView();
		for (const answer of view ? responses(view) : []) {
			remember(this.#displaySkipped, answer.key);
		}
		this.lastReplyText = undefined;
		if (echoUserText?.trim()) {
			this.#hear(echoUserText.trim());
		}
		this.#update();
	}

	/** Unlocks the browser's playback AudioContext from a user gesture (tap/click/submit) without opening the mic. */
	unlockAudio(): void {
		if (!this.#speechOutputEnabled) return;
		if (this.#playback.existingContext?.state === "running") return;
		const context = this.#playback.context();
		void context
			.resume()
			.catch(() => {})
			.then(() => {
				if (this.#running && isRunning(context) && this.audioBlocked) {
					this.audioBlocked = false;
					this.#clearError();
					this.#update();
				}
			});
	}

	/** Plays an instant pre-cached voice reaction (< 10 ms) when the child taps "Surprise Me!" and ensures speaker room is open. */
	playSurpriseReaction(): void {
		this.lastReplyText = undefined;
		if (!this.#speechOutputEnabled) return;
		if (this.#speaking()) this.#muteCurrent("new surprise");
		if (!this.#running) this.startSpeakerOnly();
		if (!this.#instant) {
			this.unlockAudio();
			return;
		}
		const context = this.#playback.context();
		void context
			.resume()
			.catch(() => {})
			.then(() => {
				if (!this.#speechOutputEnabled) return;
				playVoiceChime(context, "surprise");
				const seq = this.#fillerSeq;
				window.setTimeout(() => {
					if (seq !== this.#fillerSeq || !this.#speechOutputEnabled) return;
					void this.#playInstantReaction("surprise");
				}, 220);
			});
	}

	/** Plays an instant pre-cached voice reaction (< 10 ms) for a typed child message when speech output is ON. */
	playTypedReaction(text: string): void {
		this.clearReplyText(text);
		if (isStopCommand(text)) {
			if (this.#speaking()) this.#muteCurrent("typed stop");
			return;
		}
		if (!this.#speechOutputEnabled) return;
		if (this.#speaking()) this.#muteCurrent("new typed message");
		if (!this.#running) this.startSpeakerOnly();
		this.unlockAudio();
		void this.#playInstantReaction(classifyKidIntent(text));
	}

	/** Plays a gentle crystalline chime when the child taps to start talking. */
	playListenChime(): void {
		if (!this.#speechOutputEnabled) return;
		const context = this.#playback.context();
		void context
			.resume()
			.catch(() => {})
			.then(() => {
				if (!this.#speechOutputEnabled) return;
				playVoiceChime(context, "listen-start");
			});
	}

	/** Arms (or re-arms) the 10-second privacy auto-mute timer during a question follow-up window. */
	#armFollowUpIdleTimer(): void {
		clearTimeout(this.#followUpIdleTimer);
		this.#followUpIdleTimer = setTimeout(() => {
			if (this.#running && !this.#muted && !this.#userSpeaking && !this.#speaking()) {
				this.#log("question follow-up: 10s silence, auto-muting");
				this.#inFollowUpWindow = false;
				this.setMuted(true);
			}
		}, 10_000);
	}

	/** Opens a single privacy-safe 10-second listening window right after the robot asks a question. */
	#scheduleQuestionFollowUp(): void {
		if (!this.#micStream || !this.#speechOutputEnabled || this.#playing) return;
		clearTimeout(this.#followUpReopenTimer);
		clearTimeout(this.#followUpIdleTimer);
		this.#followUpReopenTimer = setTimeout(() => {
			if (
				!this.#running ||
				this.#playing ||
				!this.#micStream ||
				!this.#speechOutputEnabled ||
				!this.#muted ||
				this.#speaking() ||
				this.#busy
			)
				return;
			this.#log("question follow-up: reopening mic for one reply");
			// Play chime BEFORE unmuting & briefly gate mic input so our own chime never triggers speech_start.
			this.playListenChime();
			this.#ignoreMicUntil = Date.now() + 260;
			this.#inFollowUpWindow = true;
			this.setMuted(false);
			this.#armFollowUpIdleTimer();
		}, 600);
	}

	/** Starts a pre-cached robot reaction (< 10 ms) right after speech ends so live TTS chains onto its tail. */
	async #playInstantReaction(category: InstantCategory): Promise<void> {
		if (!this.#instant || !this.#speechOutputEnabled) return;
		const seq = ++this.#fillerSeq;
		const context = this.#playback.context();
		if (context.state !== "running") {
			await context.resume().catch(() => {});
		}
		if (seq !== this.#fillerSeq || !this.#speechOutputEnabled) return;
		const clip = await this.#instant.pick(category, context);
		if (!clip || seq !== this.#fillerSeq || !this.#speechOutputEnabled) return;
		// If real live TTS already started arriving, skip the filler so we never interrupt real words.
		if (this.#outstanding.size > 0) return;
		this.saying = clip.phrase.text;
		this.#playback.playInstantFiller(clip.buffer);
		this.#update();
		clearTimeout(this.#fillerTimer);
		// Safety close: if no live TTS arrives shortly after the filler, close PCM stream cleanly so phase isn't stuck on "speaking".
		const closeAfterMs = Math.round(clip.buffer.duration * 1000) + 1200;
		this.#fillerTimer = setTimeout(() => {
			if (seq !== this.#fillerSeq) return;
			if (this.#outstanding.size === 0 && this.#unsent.length === 0 && this.#playback.speaking) {
				void this.#playback.finishPcmStream();
			}
			this.#update();
		}, closeAfterMs);
	}

	/** Enables or disables automatic mic muting after each finished utterance (tap-to-talk mode). */
	setAutoMuteAfterUtterance(on: boolean): void {
		this.#autoMuteAfterUtterance = on;
	}

	/** This person's "Pause before sending" (seconds of silence that end an utterance): the room is told. */
	setPause(seconds: number): void {
		this.#pause = seconds;
		this.#sendPause();
	}

	#sendPause(): void {
		if (this.#pause !== undefined) this.#send({ type: "vad", silence: this.#pause });
	}

	/** The room's voice changed (the owner's choice): the room is told. */
	voiceChanged(): void {
		if (this.#producer()) this.#sendConfig();
	}

	get running(): boolean {
		return this.#running;
	}

	/** Whether the microphone stream is open (false in speaker-only mode until the child taps to talk). */
	get micReady(): boolean {
		return this.#micStream !== undefined;
	}

	/** Whether `start()` is currently requesting microphone access (guards rapid double-taps). */
	get starting(): boolean {
		return this.#starting !== undefined;
	}

	/** The microphone is muted: this person stays in the room and hears it, but sends nothing. */
	get muted(): boolean {
		return this.#muted;
	}

	/**
	 * Starts in text-only observation mode (zero WebSocket, zero mic, zero voice errors) when no speech server is configured:
	 * streams clean replies into `lastReplyText` and drives thinking/working robot face states live.
	 * Does NOT overwrite `#speechOutputEnabled` so flipping `speechReady` false -> true preserves spoken output.
	 */
	startTextOnly(): void {
		if (this.#running) return;
		this.#running = true;
		this.#textOnly = true;
		this.error = undefined;
		this.audioBlocked = false;
		this.#muted = true;
		this.#baseline = undefined;
		this.#skip.clear();
		const view = this.#currentView();
		if (view) this.#prime(view, "at text-only start");
		this.rebind();
		this.#update();
	}

	/**
	 * Connects to the voice room in speaker-only mode (ZERO microphone permission requested):
	 * the robot speaks replies to "Surprise Me!" or typed messages out loud by default while the mic stays off.
	 */
	startSpeakerOnly(): void {
		this.#textOnly = false;
		if (this.#running) {
			if (this.#socket === undefined) {
				this.rebind();
				this.#connect();
			}
			this.#update();
			return;
		}
		this.#running = true;
		this.error = undefined;
		this.audioBlocked = false;
		this.#muted = true;
		this.#set("connecting");
		this.#baseline = undefined;
		this.#skip.clear();
		const view = this.#currentView();
		if (view) this.#prime(view, "at speaker-only start");
		this.#log(`startSpeakerOnly: view ${view ? "present" : "absent"}`);
		this.rebind();
		this.#connect();
	}

	/**
	 * Mutes or unmutes the microphone (voice mode stays on). Muting tells the room to drop what it heard of an
	 * unfinished utterance, while delivering any already-finalized utterance held for continuation.
	 */
	setMuted(muted: boolean): void {
		clearTimeout(this.#followUpReopenTimer);
		clearTimeout(this.#followUpIdleTimer);
		if (muted === this.#muted) return;
		this.#muted = muted;
		this.#log(muted ? "microphone muted" : "microphone unmuted");
		if (muted) {
			this.#inFollowUpWindow = false;
			this.#send({ type: "reset" });
			this.#bargeInDetector.resetStreaming();
			const held = this.#interruption.reset();
			this.#userSpeaking = false;
			if (held.text) this.#deliver(held.text, held.stopped);
		}
		this.#update();
	}

	/** Starts listening; call from a user gesture (microphone permission, audio playback). Upgrades speaker-only mode cleanly. */
	async start(): Promise<void> {
		if (this.#starting) return this.#starting;
		if (this.#running && this.#micStream !== undefined) return;
		const work = this.#startInternal();
		this.#starting = work;
		try {
			await work;
		} finally {
			if (this.#starting === work) this.#starting = undefined;
		}
	}

	async #startInternal(): Promise<void> {
		if (this.#running && this.#micStream !== undefined) return;
		const upgrading = this.#running && this.#micStream === undefined;
		if (!upgrading) {
			this.#running = true;
			this.error = undefined;
			this.audioBlocked = false;
			this.#set("connecting");
			this.#baseline = undefined;
			this.#skip.clear();
			const view = this.#currentView();
			if (view) this.#prime(view, "at start");
			this.#log(`start: view ${view ? "present" : "absent"}`);
		} else {
			this.#log("start: upgrading speaker-only room with microphone");
		}
		this.#muted = false;
		let micAudioContext: AudioContext | undefined;
		try {
			// Construct & resume the mic AudioContext synchronously inside the user gesture (critical for iOS/Safari).
			micAudioContext = new AudioContext();
			void micAudioContext.resume().catch(() => {});
			// Start microphone capture with echo cancellation enabled; headphones disable it right after (`#followOutput`).
			this.#echoCancellation = true;
			const micStream = await this.#openMicrophone(true);
			this.#micStream = micStream;
			if (!this.#running) {
				void micAudioContext.close().catch(() => {});
				return this.#release();
			}
			this.#micAudioContext = micAudioContext;
			this.#micSource = micAudioContext.createMediaStreamSource(micStream);
			const micProcessor = micAudioContext.createScriptProcessor(1024, 1, 1);
			micProcessor.onaudioprocess = (event) => {
				const input = event.inputBuffer.getChannelData(0);
				this.#microphone(input, event.inputBuffer.sampleRate);
			};
			// Zero-gain sink keeps ScriptProcessorNode active without routing mic signal to speakers.
			const micSink = micAudioContext.createGain();
			micSink.gain.value = 0;
			this.#micSource.connect(micProcessor);
			micProcessor.connect(micSink);
			micSink.connect(micAudioContext.destination);
			this.#micProcessor = micProcessor;
			this.#log(`local STT started: browserRate=${micAudioContext.sampleRate} ${this.#describe(micAudioContext)}`);
			// A suspended microphone context stops the microphone (its processor no longer runs).
			const ctxRef = micAudioContext;
			ctxRef.onstatechange = () => {
				this.#log(`mic context ${this.#describe(ctxRef)}`);
				this.#checkContext(ctxRef);
			};
			// Where the sound goes (labels are readable once the microphone is allowed), now and on every change.
			void this.#logDevices();
			this.#followOutput();
			navigator.mediaDevices?.addEventListener("devicechange", this.#onDevices);
			const wake = await navigator.wakeLock?.request("screen").catch(() => undefined);
			if (!this.#running) {
				void wake?.release().catch(() => {});
				return;
			}
			this.#wakeLock = wake;
		} catch (error) {
			if (upgrading) {
				// Clean up any partially opened mic resources while keeping speaker-only output alive.
				navigator.mediaDevices?.removeEventListener("devicechange", this.#onDevices);
				this.#micProcessor?.disconnect();
				this.#micProcessor = undefined;
				this.#micSource?.disconnect();
				this.#micSource = undefined;
				for (const track of this.#micStream?.getTracks() ?? []) track.stop();
				this.#micStream = undefined;
				if (this.#micAudioContext) this.#micAudioContext.onstatechange = null;
				void (this.#micAudioContext ?? micAudioContext)?.close().catch(() => {});
				this.#micAudioContext = undefined;
				this.#muted = true;
				this.#report(messageOf(error));
				return;
			}
			void micAudioContext?.close().catch(() => {});
			this.#fail(messageOf(error));
			return;
		}
		if (!this.#running) return;
		this.#textOnly = false;
		if (!upgrading || this.#socket === undefined) {
			this.rebind();
			this.#connect();
		} else {
			this.#update();
		}
		this.#checkContext(this.#micAudioContext);
	}

	stop(): void {
		if (!this.#running) return;
		this.#log("stop");
		this.#running = false;
		this.#transcripts.clear();
		this.#release();
		this.error = undefined;
		this.audioBlocked = false;
		this.#set("off");
	}

	/** Follows the conversation's current reference: call when it changes. */
	rebind(): void {
		if (!this.#running) return;
		// What waits goes through the new reference.
		if (this.#transcripts.size > 0) void this.#transcripts.flush();
		const chat = this.#chat();
		const view = chat?.view;
		if (view === this.#view) return;
		this.#unsubscribe?.();
		this.#unsubscribe = undefined;
		this.#view = view;
		this.#busy = false;
		this.#log(view ? "conversation attached" : "conversation detached");
		if (chat !== undefined && view !== undefined)
			this.#unsubscribe = follow(
				view,
				chat.run,
				(value) => this.#onView(value),
				(why) => {
					// The next rebind follows it again.
					this.#view = undefined;
					this.#report(`Conversation unavailable: ${why}`);
				},
			);
		this.#update();
	}

	/** Whether an answer is being read (asked for or playing): a tap on the orb then calls `interrupt()`. */
	get reading(): boolean {
		return this.#running && this.#speaking();
	}

	/** Stops reading the answers known so far; voice mode stays on, and the agent keeps working. */
	interrupt(): void {
		if (!this.#speaking()) return;
		this.#log("tapped: speech stopped");
		this.#muteCurrent("tap");
		this.#update();
	}

	/** Resumes blocked audio; call from a user gesture (a tap on the orb). */
	unblock(): void {
		this.#log("unblock tapped");
		for (const context of [this.#playback.existingContext, this.#micAudioContext])
			void context
				?.resume()
				.catch(() => {})
				.then(() => this.#checkContext(context));
	}

	#release(): void {
		clearTimeout(this.#reconnect);
		clearTimeout(this.#heardTimer);
		clearTimeout(this.#errorTimer);
		clearTimeout(this.#fillerTimer);
		clearTimeout(this.#followUpReopenTimer);
		clearTimeout(this.#followUpIdleTimer);
		this.#fillerSeq++;
		this.#connectSeq++;
		this.#textOnly = false;
		this.#lastSpokenEndedWithQuestion = false;
		this.#inFollowUpWindow = false;
		this.#sentences.clear();
		this.#instant?.dropDecoded();
		this.#unsubscribe?.();
		this.#unsubscribe = undefined;
		this.#view = undefined;
		this.#socket?.close();
		this.#socket = undefined;
		this.#cancelSpeech("voice mode off");
		this.#playback.close();
		this.#micProcessor?.disconnect();
		this.#micProcessor = undefined;
		this.#micSource?.disconnect();
		this.#micSource = undefined;
		for (const track of this.#micStream?.getTracks() ?? []) track.stop();
		this.#micStream = undefined;
		if (this.#micAudioContext) this.#micAudioContext.onstatechange = null;
		void this.#micAudioContext?.close().catch(() => {});
		this.#micAudioContext = undefined;
		void this.#wakeLock?.release().catch(() => {});
		this.#wakeLock = undefined;
		this.#skip.clear();
		this.#displaySkipped.clear();
		this.#chunkers.clear();
		this.#silenced.clear();
		this.#sentenceIndex.clear();
		this.#members.clear();
		this.#talking.clear();
		this.#baseline = undefined;
		this.#userSpeaking = false;
		this.#busy = false;
		this.#working = false;
		this.#bargeInDetector.resetStreaming();
		this.#interruption.reset();
		this.#resampler.reset();
		this.heard = undefined;
		this.lastReplyText = undefined;
		navigator.mediaDevices?.removeEventListener("devicechange", this.#onDevices);
	}

	#fail(message: string): void {
		console.error(`[voice] ${message}`);
		this.#log(`failed: ${message}`);
		this.#running = false;
		this.#release();
		this.error = message;
		this.#set("error");
	}

	/** Shows `message` (for a few seconds unless `sticky`) and logs it. */
	#report(message: string, sticky = false): void {
		console.error(`[voice] ${message}`);
		this.#log(`error: ${message}`);
		this.error = message;
		clearTimeout(this.#errorTimer);
		if (!sticky)
			this.#errorTimer = setTimeout(() => {
				if (this.error !== message) return;
				this.error = undefined;
				this.#update();
			}, ERROR_MS);
		this.#update();
	}

	#clearError(): void {
		if (this.audioBlocked) return;
		clearTimeout(this.#errorTimer);
		this.error = undefined;
	}

	/** A context that does not run is resumed if it can be; else the audio counts as blocked. */
	#checkContext(context: AudioContext | undefined): void {
		if (!context || !this.#running) return;
		if (isRunning(context)) {
			if (!this.audioBlocked) return;
			const playback = this.#playback.existingContext;
			if (this.#micAudioContext && !isRunning(this.#micAudioContext)) return;
			if (playback && !isRunning(playback)) return;
			this.audioBlocked = false;
			this.#clearError();
			this.#update();
			return;
		}
		void this.#resume(context).then((running) => {
			if (!running && this.#running) this.#blockAudio();
		});
	}

	/** Whether `context` runs, resuming it if it can (without a gesture `resume()` may stay pending). */
	async #resume(context: AudioContext): Promise<boolean> {
		if (isRunning(context)) return true;
		const started = performance.now();
		let timer: ReturnType<typeof setTimeout> | undefined;
		await Promise.race([
			context.resume().catch(() => {}),
			new Promise<void>((resolve) => {
				timer = setTimeout(resolve, RESUME_WAIT_MS);
			}),
		]);
		clearTimeout(timer);
		this.#log(`resume: ${context.state} after ${Math.round(performance.now() - started)} ms`);
		return isRunning(context);
	}

	/** Audio cannot play (or the microphone not run): what is queued is dropped rather than waited for. */
	#blockAudio(): void {
		this.#log("audio blocked");
		this.#cancelSpeech("audio blocked");
		this.audioBlocked = true;
		this.#report("Audio is blocked: tap anywhere", true);
	}

	#connect(): void {
		const seq = ++this.#connectSeq;
		void this.#room.address().then(
			(address) => {
				if (this.#running && seq === this.#connectSeq && this.#socket === undefined) this.#open(address);
			},
			(error: unknown) => {
				if (!this.#running || seq !== this.#connectSeq) return;
				if (this.#speechOutputEnabled || !this.#muted) {
					this.#report(`Voice room unavailable: ${messageOf(error)}; trying again`, true);
				}
				const delay = this.#reconnectDelayMs;
				this.#reconnectDelayMs = Math.min(15_000, this.#reconnectDelayMs * 2);
				this.#reconnect = setTimeout(() => this.#running && this.#connect(), delay);
			},
		);
	}

	#open(address: string): void {
		const socket = new WebSocket(`${location.origin.replace(/^http/, "ws")}${address}`);
		socket.binaryType = "arraybuffer";
		this.#socket = socket;
		socket.onopen = () => {
			this.#reconnectDelayMs = 2000;
			this.#log("room socket open");
			this.#update();
		};
		socket.onmessage = (event) => {
			if (this.#socket !== socket) return;
			if (event.data instanceof ArrayBuffer) {
				this.#onAudio(new Uint8Array(event.data));
				return;
			}
			try {
				this.#onEvent(JSON.parse(String(event.data)) as RoomEvent);
			} catch (error) {
				console.error("[voice] bad room event", error);
			}
		};
		socket.onerror = () => {
			if (this.#socket !== socket) return;
			console.error("[voice] speech service socket error");
			this.#log("socket error");
		};
		socket.onclose = (event) => {
			if (this.#socket !== socket || !this.#running) return;
			this.#log(`socket closed: ${event.code} ${event.reason}`);
			this.#socket = undefined;
			this.#userSpeaking = false;
			this.#forgetUtterances();
			this.#bargeInDetector.resetStreaming();
			this.#talking.clear();
			// What the room was saying ends with it (a new socket gets the current utterance in its welcome).
			this.#cancelSpeech("room disconnected", false, false);
			// The bridge refusing for want of a speech service (1013, `voice.ts`) says so, and is asked again less often:
			// it lasts until someone sets the token.
			const unset = event.code === UNSET_CODE;
			const permanent = PERMANENT_CLOSE_CODES.has(event.code);
			const code = event.code && event.code !== 1000 && event.code !== 1005 ? ` (${event.code})` : "";
			const why = event.reason === "" ? "" : `: ${event.reason}`;
			if (this.#speechOutputEnabled || !this.#muted) {
				this.#report(
					unset
						? event.reason
						: permanent
							? `Speech service rejected connection${code}${why}`
							: `Speech service disconnected${code}${why}; reconnecting`,
					true,
				);
			}
			if (permanent) {
				this.#update();
				return;
			}
			const delay = unset ? UNSET_RETRY_MS : this.#reconnectDelayMs;
			if (!unset) this.#reconnectDelayMs = Math.min(15_000, this.#reconnectDelayMs * 2);
			this.#reconnect = setTimeout(() => this.#running && this.#connect(), delay);
		};
	}

	/** Sends `command` to the room (dropped while it is not connected). */
	#send(command: RoomCommand): void {
		if (this.#socket?.readyState === WebSocket.OPEN) this.#socket.send(JSON.stringify(command));
	}

	/** The owner's voice for the room. */
	#sendConfig(): void {
		const { engine, voice, speed, language } = this.#settings();
		this.#send({
			type: "config",
			...(engine ? { engine } : {}),
			...(voice ? { voice } : {}),
			speed,
			...(language ? { language } : {}),
		});
	}

	/** A binary room frame: the agent's speech, or someone's microphone. */
	#onAudio(frame: Uint8Array): void {
		const audio = parseRoomFrame(frame);
		if (!audio || !this.#speechOutputEnabled) return;
		if (audio.kind === HUMAN_AUDIO) this.#playback.pushHumanAudio(audio.id, audio.pcm, HUMAN_RATE);
		else if (audio.kind === AGENT_AUDIO && this.#outstanding.has(audio.id) && !this.#isSilenced(audio.id))
			this.#playback.pushPcmAudio(audio.pcm, this.#rates.get(audio.id));
	}

	/** The answer an utterance ID belongs to (`<answer>-<index>`), if it is one of ours. */
	#isSilenced(id: string): boolean {
		const dash = id.lastIndexOf("-");
		return dash > 0 && this.#silenced.has(id.slice(0, dash));
	}

	#onEvent(event: RoomEvent): void {
		if (event.type === "welcome") {
			this.#log(`welcome: room ${event.room} as ${event.you.id}, ${event.members.length} members`);
			this.#clearError();
			this.#me = event.you.id;
			this.#members.clear();
			for (const member of event.members) this.#members.set(member.id, member);
			this.#sendPause();
			if (this.#producer()) this.#sendConfig();
			// Joined mid-utterance: its remaining audio follows.
			if (event.current) this.#onSpeechStart(event.current.id, event.current.sampleRate);
		} else if (event.type === "member_joined" || event.type === "member_updated")
			this.#members.set(event.member.id, event.member);
		else if (event.type === "member_left") {
			this.#members.delete(event.member.id);
			this.#talking.delete(event.member.id);
		} else if (event.type === "config") this.#log(`room voice ${event.engine}/${event.voice} ${event.speed}`);
		else if (event.type === "vad") this.#log(`pause before sending: ${event.silence} s`);
		else if (event.type === "speak_ack") {
			if (event.duplicate) {
				this.#log(`sentence ${event.id}: already said (another tab)`);
				this.#onSpeechEnd(event.id, "done");
			}
		} else if (event.type === "tts_start") this.#onSpeechStart(event.id, event.sampleRate);
		else if (event.type === "tts_done") this.#onSpeechEnd(event.id, event.cancelled ? "cancelled" : "done");
		else if (event.type === "tts_error") {
			this.#report(`Speech failed: ${event.message}`);
			this.#onSpeechEnd(event.id, "failed");
		} else if (event.type === "talking") {
			if (event.participant === this.#me) return;
			if (event.on) this.#talking.add(event.participant);
			else this.#talking.delete(event.participant);
		} else if (event.type === "speech_start") {
			clearTimeout(this.#followUpIdleTimer);
			this.#log(`speech_start${this.#speaking() ? " (while speaking)" : ""}`);
			this.#userSpeaking = true;
			this.#interruption.speechStart();
		} else if (event.type === "speech_end") {
			// The next utterance may start before this one's final arrives: speaking follows the VAD, not the finals.
			this.#log("speech_end");
			this.#userSpeaking = false;
			if (this.#inFollowUpWindow && !this.#muted) this.#armFollowUpIdleTimer();
		} else if (event.type === "interim") {
			this.#log(`interim: ${event.text.length} chars, decoded in ${event.ms} ms`);
			this.#interruption.interim(event.text);
		} else if (event.type === "error") {
			if (event.id !== undefined) this.#onSpeechEnd(event.id, "failed");
			// Frames over the room's rate are dropped there; worth a log line, not an alarm.
			if (event.code === "mic_rate") this.#log(`room: ${event.message}`);
			else this.#report(event.message);
		} else if (event.type === "final") {
			const text = event.text.trim();
			this.#log(`final: ${text.length} chars, decoded in ${event.ms} ms`);
			// Words, or nothing: noise and the agent's own speech heard back are never sent; a final the next utterance
			// already follows waits for it (interruption.ts).
			const message = this.#interruption.final(text);
			if (message.text) {
				this.#inFollowUpWindow = false;
				this.#deliver(message.text, message.stopped);
			} else if (this.#inFollowUpWindow && !this.#muted) {
				this.#armFollowUpIdleTimer();
			}
		}
		this.#update();
	}

	/** Drops any unfinished utterances cleanly without speaking or sending them during mute/disconnect. */
	#forgetUtterances(): void {
		this.#interruption.reset();
	}

	/** A final transcript with words: a stop command, or this person's message. */
	#deliver(text: string, stopped: boolean): void {
		this.#hear(text);
		// "Stop" whose interim already stopped the agent is still a stop, not a message.
		if (isStopCommand(text) && (stopped || this.#busy || this.#speaking())) {
			this.#log("stop command: stopping");
			this.#muteCurrent("stop command");
			if (this.#autoMuteAfterUtterance) this.setMuted(true);
			void this.#chat()
				?.stop()
				.then(({ restored }) =>
					this.#log(restored.length > 0 ? `stopped; ${restored.length} queued message(s) withdrawn` : "stopped"),
				)
				.catch((error: unknown) => this.#report(`Stop failed: ${messageOf(error)}`));
			return;
		}
		const chat = this.#chat();
		const message = voiceMessage(text, chat?.chatMode ?? false, chat?.agentName);
		// What Pi was saying is superseded by a message for Pi (in chat mode, people talking with each other leave Pi
		// be).
		if (message.interrupts) this.#muteCurrent("new message");
		// Talking to Pi interrupts, as in a conversation: a busy run is stopped before the first such message (unless
		// its words stopped it already), so it is answered now. Work handed to a doer subagent keeps going.
		this.#transcripts.push(message.text, message.interrupts && !stopped);
		if (this.#autoMuteAfterUtterance) this.setMuted(true);
		// Instant < 10 ms pre-cached robot reaction while Gemini streams token #1 (live TTS chains seamlessly onto its tail).
		if (message.interrupts && this.#producer()) {
			void this.#playInstantReaction(classifyKidIntent(text));
		}
	}

	#hear(text: string): void {
		this.heard = text;
		clearTimeout(this.#heardTimer);
		this.#heardTimer = setTimeout(() => {
			this.heard = undefined;
			this.#update();
		}, HEARD_MS);
	}

	/** Maps the active voice phase onto the barge-in detector phase. */
	#bargeInPhase(): BargeInPhase {
		return bargeInPhase({
			hearing: this.#userSpeaking || this.#bargeInDetector.isStreaming(),
			playing: this.#playback.speaking,
		});
	}

	/** Processes captured microphone audio frames and streams them (or acoustic barge-in preroll) to the room. */
	#microphone(input: Float32Array, sampleRate: number): void {
		// Muted: nothing is sent, and the barge-in detector neither buffers nor listens.
		if (this.#muted) return;
		const socket = this.#socket;
		if (!this.#running || socket?.readyState !== WebSocket.OPEN) return;
		const pcm = this.#resampler.push(input, sampleRate);
		this.#interruption.tick();
		const phase = this.#bargeInPhase();
		const barge = this.#bargeInDetector.observeMic(input, sampleRate, pcm, phase, this.#playback.speaking);
		this.#logLevels();
		if (barge.triggered) {
			const metrics = barge.metrics
				? ` rms=${barge.metrics.micRms.toFixed(4)} floor=${this.#bargeInDetector.floor.toFixed(4)} residual=${barge.metrics.residualRatio.toFixed(3)}`
				: "";
			this.#log(`barge-in during ${phase}: metrics${metrics}`);
			this.#startBargeInStream(socket, barge.preroll ?? new Int16Array());
			return;
		}
		if (
			this.#bargeInDetector.isStreaming() ||
			(Date.now() >= this.#ignoreMicUntil && this.#bargeInDetector.shouldStreamMicNormally(phase))
		) {
			if (socket.bufferedAmount <= MAX_CLIENT_BUFFERED_BYTES) {
				socket.send(pcm as Int16Array<ArrayBuffer>);
			}
		}
	}

	/**
	 * Starts barge-in streaming with preroll audio while the speaker talks; interruption.ts decides when to stop playback.
	 * agent goes on speaking, and only words the room hears interrupt (interruption.ts).
	 */
	#startBargeInStream(socket: WebSocket, preroll: Int16Array): void {
		this.#interruption.trigger();
		this.#ignoreMicUntil = 0;
		// The room takes microphone frames of at most 16000 bytes: the second of preroll goes in parts.
		for (let at = 0; at < preroll.length; at += MAX_MIC_SAMPLES) {
			if (socket.bufferedAmount > MAX_CLIENT_BUFFERED_BYTES) break;
			socket.send(preroll.slice(at, Math.min(preroll.length, at + MAX_MIC_SAMPLES)));
		}
		this.#log("barge-in candidate: forwarded mic preroll");
		this.#update();
	}

	/** The text of the latest answers, which the agent may be saying now (to tell its echo from the speaker). */
	#recentAnswers(): string[] {
		const view = this.#currentView();
		return view
			? responses(view)
					.slice(-2)
					.map((answer) => answer.text)
			: [];
	}

	#onView(view: ConversationView | null): void {
		if (!view) return;
		const live = view.docs["pi.live"] as
			| { run?: unknown; tools?: { status?: string; result?: unknown }[] }
			| undefined;
		this.#busy = Boolean(live?.run);
		this.#working = (live?.tools ?? []).some((slot) => slot.result === undefined);
		// Only answers that start after voice mode did are read, and only by the owner's browser (the room says them).
		if (!this.#baseline) this.#prime(view, "on the first view");
		if (!this.#producer()) {
			this.#update();
			return;
		}
		const baseline = this.#baseline;
		const currentAnswers = responses(view);
		const liveKeys = new Set(currentAnswers.map((a) => a.key));
		// Prune vanished/aborted streaming answer keys so `#chunkers.size > 0` can never deadlock `#endStreamWhenDone()`.
		for (const key of this.#chunkers.keys()) {
			if (!liveKeys.has(key)) {
				this.#chunkers.delete(key);
				this.#sentenceIndex.delete(key);
			}
		}
		for (const answer of currentAnswers) {
			if (
				baseline &&
				(answer.key === baseline.live || (answer.entry !== undefined && answer.entry <= baseline.entry))
			) {
				remember(this.#skip, answer.key);
				continue;
			}
			// Always update clean display text for post-baseline answers not explicitly cleared by the user.
			if (!this.#displaySkipped.has(answer.key) && answer.text.trim()) {
				const cleanReply = stripMarkdownForDisplay(answer.text);
				if (cleanReply) {
					this.lastReplyText = cleanReply.length > 340 ? `…${cleanReply.slice(-337)}` : cleanReply;
				}
			}
			if (this.#skip.has(answer.key)) continue;
			let chunker = this.#chunkers.get(answer.key);
			if (!chunker) {
				chunker = new SpeechChunker(this.#settings().language);
				this.#chunkers.set(answer.key, chunker);
				this.#log(`answer ${answer.key}: new${answer.entry === undefined ? "" : ` (entry ${answer.entry})`}`);
			}
			const sentences = chunker.push(answer.text, answer.done || answer.closed);
			for (const sentence of sentences) this.#enqueue(answer.key, sentence);
			if (sentences.length > 0 || answer.done)
				this.#log(`answer ${answer.key}: ${sentences.length} sentences queued${answer.done ? ", done" : ""}`);
			if (answer.done) {
				this.#chunkers.delete(answer.key);
				this.#sentenceIndex.delete(answer.key);
				remember(this.#skip, answer.key);
			}
		}
		if (!this.#busy && this.#chunkers.size > 0) {
			// If the agent run ended without marking a streaming answer done, release stale chunkers to prevent deadlock.
			for (const [key, ch] of this.#chunkers) {
				const match = currentAnswers.find((a) => a.key === key);
				if (match) {
					for (const s of ch.flush(match.text)) this.#enqueue(key, s);
				}
				this.#chunkers.delete(key);
				this.#sentenceIndex.delete(key);
			}
		}
		this.#endStreamWhenDone();
		this.#update();
	}

	#prime(view: ConversationView, when: string): void {
		const baseline = baselineOf(view);
		this.#baseline = baseline;
		const old = responses(view).length;
		this.#log(
			`primed ${when}: ${old} answers present, up to entry ${baseline.entry}${baseline.live ? `, streaming ${baseline.live}` : ""}`,
		);
	}

	#currentView(): ConversationView | null {
		try {
			return this.#chat()?.view.value ?? null;
		} catch {
			// The reference is not live.
			return null;
		}
	}

	/** Stops reading, and never reads the rest of the answers known so far. */
	#muteCurrent(reason: string, bargeIn = false): void {
		if (this.#speaking() || this.#chunkers.size > 0)
			this.#log(`muted (${reason}): ${[...this.#chunkers.keys()].join(", ") || "the queue"}`);
		for (const key of this.#chunkers.keys()) {
			remember(this.#skip, key);
			remember(this.#silenced, key);
		}
		this.#chunkers.clear();
		let view: ConversationView | null = null;
		try {
			view = this.#view?.value ?? null;
		} catch {
			// The reference ended; its answers are skipped once it is back (they are known by then).
		}
		for (const answer of view ? responses(view) : []) {
			remember(this.#skip, answer.key);
			remember(this.#silenced, answer.key);
		}
		// What plays now, too (a guest may not know its answer yet).
		for (const id of this.#outstanding.keys()) {
			const dash = id.lastIndexOf("-");
			if (dash > 0) remember(this.#silenced, id.slice(0, dash));
		}
		this.#cancelSpeech(reason, bargeIn);
	}

	#speaking(): boolean {
		return this.#playback.speaking || this.#outstanding.size > 0 || this.#unsent.length > 0;
	}

	/** Has the room say the `answer`'s next sentence (the owner's), under its stable ID. */
	#enqueue(answer: string, text: string): void {
		if (!this.#speechOutputEnabled) return;
		const index = this.#sentenceIndex.get(answer) ?? 0;
		this.#sentenceIndex.set(answer, index + 1);
		const id = `${answer}-${index}`;
		// The room drops commands while it reconnects: a sentence asked for then is lost, not waited for (120 s).
		if (this.#socket?.readyState !== WebSocket.OPEN) {
			this.#log(`sentence ${id}: room not connected, skipped`);
			return;
		}
		this.#unsent.push({ id, text });
		this.#sentences.set(id, text);
		this.#lastSpokenEndedWithQuestion = /[?？]\s*["'»”)」』）]*$/.test(text.trim());
		this.#sendSentences();
		this.#update();
	}

	/** Sends waiting sentences while the room holds fewer than MAX_IN_ROOM of them. */
	#sendSentences(): void {
		const cfg = this.#settings();
		const agentName = this.#chat()?.agentName;
		while (this.#outstanding.size < MAX_IN_ROOM) {
			const next = this.#unsent.shift();
			if (!next) return;
			const { id, text } = next;
			this.#expect(id);
			// Apply phonetic pronunciation rules ONLY on the TTS payload — `#sentences` keeps crisp clean text for `.said`!
			const spoken = normalizeForTts(text, {
				language: cfg.language,
				robotName: agentName,
				spokenRobotName: cfg.spokenRobotName,
				dictionary: cfg.ttsDictionary,
			});
			this.#send({ type: "speak", id, text: spoken });
			this.#log(`sentence ${id}: ${spoken.length} chars, asked`);
		}
	}

	/** An utterance to wait for (asked, or started in the room), given up if it never ends. */
	#expect(id: string): void {
		if (this.#outstanding.has(id)) return;
		this.#outstanding.set(
			id,
			setTimeout(() => {
				if (!this.#outstanding.has(id)) return;
				this.#log(`sentence ${id}: never ended; given up`);
				this.#onSpeechEnd(id, "failed");
			}, SPEAK_TIMEOUT_MS),
		);
	}

	#onSpeechStart(id: string, sampleRate: number): void {
		if (!this.#speechOutputEnabled || this.#isSilenced(id)) return;
		clearTimeout(this.#fillerTimer);
		this.#expect(id);
		this.#rates.set(id, sampleRate);
		this.saying = this.#sentences.get(id) ?? this.saying;
		this.#log(`sentence ${id}: start ${sampleRate} Hz`);
		if (!this.#playback.speaking) this.#playback.startPcmStream(sampleRate);
		this.#update();
	}

	#onSpeechEnd(id: string, result: "done" | "cancelled" | "failed"): void {
		clearTimeout(this.#outstanding.get(id));
		if (!this.#outstanding.delete(id)) return;
		this.#rates.delete(id);
		this.#sentences.delete(id);
		this.#log(`sentence ${id}: ${result}`);
		if (this.#socket?.readyState === WebSocket.OPEN) this.#sendSentences();
		this.#endStreamWhenDone();
		this.#update();
	}

	/** Nothing more to say for now (no utterance pending, and either answer done or a tool is running): end PCM cleanly. */
	#endStreamWhenDone(): void {
		if (
			this.#outstanding.size > 0 ||
			this.#unsent.length > 0 ||
			(this.#chunkers.size > 0 && !this.#working) ||
			!this.#playback.speaking
		)
			return;
		void this.#playback.finishPcmStream();
	}

	/**
	 * Cancels pending and playing speech output; owner interruption also cancels the room utterance.
	 * the room's (everyone stops hearing it), unless only this browser's playback ends (`room` false).
	 */
	#cancelSpeech(reason: string, bargeIn = false, room = true): void {
		clearTimeout(this.#fillerTimer);
		clearTimeout(this.#followUpReopenTimer);
		clearTimeout(this.#followUpIdleTimer);
		this.#fillerSeq++;
		this.#lastSpokenEndedWithQuestion = false;
		this.#inFollowUpWindow = false;
		if (room && this.#producer() && this.#outstanding.size > 0) this.#send({ type: "cancel" });
		for (const timer of this.#outstanding.values()) clearTimeout(timer);
		this.#outstanding.clear();
		this.#unsent.length = 0;
		this.#rates.clear();
		this.#sentences.clear();
		if (bargeIn) this.#playback.cancelSpeechForBargeIn();
		else this.#playback.cancelSpeech(reason);
	}

	/** Opens the microphone with echo cancellation configured as requested and logs audio track settings. */
	async #openMicrophone(echoCancellation: boolean): Promise<MediaStream> {
		const constraints = micAudioConstraints(echoCancellation);
		const stream = await navigator.mediaDevices.getUserMedia({ audio: constraints, video: false });
		const [audioTrack] = stream.getAudioTracks();
		await audioTrack?.applyConstraints(constraints).catch((error: unknown) => {
			this.#log(`mic constraint apply failed: ${messageOf(error)}`);
		});
		const settings = audioTrack?.getSettings();
		if (settings) this.#log(`mic settings: ${JSON.stringify(settings)}`);
		return stream;
	}

	/** Whether the default output wants the echo canceller (see `echoCancellationFor`); on when it cannot tell. */
	async #echoCancellationWanted(): Promise<boolean> {
		try {
			return echoCancellationFor(await navigator.mediaDevices.enumerateDevices());
		} catch {
			return true;
		}
	}

	/**
	 * Reopens the microphone when the output changed between headphones and speakers: the echo canceller is a property
	 * of the capture, which Chrome does not change on a running track. The new stream feeds the same processor; the
	 * old one stops once it is replaced.
	 */
	#followOutput(): void {
		this.#reopening = this.#reopening
			.then(async () => {
				const wanted = await this.#echoCancellationWanted();
				const context = this.#micAudioContext;
				const processor = this.#micProcessor;
				if (!this.#running || !context || !processor || wanted === this.#echoCancellation) return;
				this.#log(
					`output ${wanted ? "is a speaker" : "is headphones"}: microphone echo cancellation ${wanted ? "on" : "off"}`,
				);
				let stream: MediaStream;
				try {
					stream = await this.#openMicrophone(wanted);
				} catch (error) {
					this.#log(`microphone reopen failed: ${messageOf(error)}`);
					return;
				}
				if (!this.#running || this.#micAudioContext !== context || this.#micProcessor !== processor) {
					for (const track of stream.getTracks()) track.stop();
					return;
				}
				const source = context.createMediaStreamSource(stream);
				source.connect(processor);
				this.#micSource?.disconnect();
				for (const track of this.#micStream?.getTracks() ?? []) track.stop();
				this.#micSource = source;
				this.#micStream = stream;
				this.#echoCancellation = wanted;
			})
			.catch((error: unknown) => {
				this.#log(`microphone output follow failed: ${messageOf(error)}`);
			});
	}

	/**
	 * The microphone's levels for the voice log, about once a second while the agent's speech plays or someone is louder
	 * than the floor (every ten seconds otherwise): raw RMS before any threshold, the floor and the level required, the
	 * residual ratio. Telling the speaker's level with and without the agent's speech apart shows whether the echo
	 * canceller swallows them, or the microphone is too quiet.
	 */
	#logLevels(): void {
		const now = Date.now();
		if (now - this.#levelsTaken < LEVELS_MS) return;
		this.#levelsTaken = now;
		const digits = (value: number) => value.toFixed(4);
		for (const levels of this.#bargeInDetector.takeLevels()) {
			const loud = levels.peakRms >= 2 * levels.floor;
			if (!levels.playing && !loud && now - this.#quietLogged < QUIET_LEVELS_MS) continue;
			if (!levels.playing) this.#quietLogged = now;
			const residual =
				levels.maxResidual === undefined
					? ""
					: `, residual at peak ${levels.residualAtPeak?.toFixed(2) ?? "?"} max ${levels.maxResidual.toFixed(2)}`;
			this.#log(
				`mic levels ${levels.playing ? "while the agent speaks" : "while listening"} (echo cancellation ${this.#echoCancellation ? "on" : "off"}): ${levels.frames} frames, rms peak ${digits(levels.peakRms)} mean ${digits(levels.meanRms)}, floor ${digits(levels.floor)}, level ${digits(levels.level)}, peak/floor ${(levels.peakRms / Math.max(levels.floor, 1e-6)).toFixed(1)}${residual}, ${levels.candidates} over both`,
			);
		}
	}

	/** The audio devices by label (never their IDs), and the output the playback context uses where the browser says. */
	async #logDevices(): Promise<void> {
		try {
			const devices = await navigator.mediaDevices.enumerateDevices();
			const labels = (kind: MediaDeviceKind) =>
				devices
					.filter((device) => device.kind === kind)
					.map((device) => device.label || "(no label)")
					.join(" | ") || "none listed";
			const context = this.#playback.existingContext as (AudioContext & { sinkId?: unknown }) | undefined;
			const sink = !context
				? "no playback context yet"
				: !("sinkId" in context)
					? "sinkId not exposed"
					: context.sinkId === ""
						? "sinkId default"
						: typeof context.sinkId === "string"
							? "sinkId chosen device"
							: "sinkId none";
			this.#log(`devices: outputs ${labels("audiooutput")}; inputs ${labels("audioinput")}; ${sink}`);
		} catch (error) {
			this.#log(`devices unknown: ${messageOf(error)}`);
		}
	}

	#describe(context: AudioContext): string {
		const latency = (seconds: number | undefined) => (seconds === undefined ? "?" : Math.round(seconds * 1000));
		return `${context.state} ${context.sampleRate} Hz, latency ${latency(context.baseLatency)}+${latency(context.outputLatency)} ms`;
	}

	/** Logs diagnostic voice events only when explicit debug mode is enabled. */
	#log(message: string): void {
		if ((globalThis as { __ARCADE_VOICE_DEBUG__?: boolean }).__ARCADE_VOICE_DEBUG__) {
			console.debug(`[voice] ${message}`);
		}
	}

	#update(): void {
		if (!this.#running) return;
		const quietTypingOnly =
			this.#textOnly || (!this.#speechOutputEnabled && this.#muted && this.#socket === undefined);
		const phase: VoicePhase =
			!quietTypingOnly && this.#socket?.readyState !== WebSocket.OPEN
				? "connecting"
				: this.#playback.speaking
					? "speaking"
					: this.#userSpeaking
						? "hearing"
						: this.#outstanding.size > 0
							? "preparing"
							: this.#talking.size > 0
								? "talking"
								: this.#busy
									? this.#working
										? "working"
										: "thinking"
									: "listening";
		// End barge-in streaming once the phase leaves "hearing".
		// A barge-in candidate streams while the agent speaks, until words confirm it or it is dropped.
		if (phase !== "hearing" && !this.#userSpeaking && !this.#interruption.pending)
			this.#bargeInDetector.resetStreaming();
		this.#set(phase);
	}

	#set(phase: VoicePhase): void {
		this.phase = phase;
		// What the robot said stays under its face while it talks, and goes once it stops talking.
		if (phase !== "speaking" && phase !== "preparing") this.saying = undefined;
		this.#onChange();
	}
}
