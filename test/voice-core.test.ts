// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Marsmensch <928334+Marsmensch@users.noreply.github.com>
// Unit tests for voice protocol decoding, barge-in interruption, ordered transcript delivery,
// capture policy, answer extraction, and app route parsing/formatting.

import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { describe, it } from "node:test";
import { BACKGROUND_CONTEXT, type Ctx, type WorkspaceId } from "@earendil-works/pi-roam/v1";
import type { HttpRequest } from "@earendil-works/pi-roam/v1/server";
import type { ConversationView } from "@earendil-works/pi-roam/v1/web";
import { DEFAULT_VOICE_PROFILE, type GameId } from "../contract.ts";
import { LAB_SETTINGS, LAB_STUDIO, labRoute, MAIN } from "../lab-route.ts";
import { responses } from "../voice/answers.ts";
import { BargeInDetector, Pcm16kResampler } from "../voice/barge-in.ts";
import { ttsStepsForQuality, VoiceEngine } from "../voice/engine.ts";
import { InstantVoiceCache } from "../voice/instant-cache.ts";
import { CANDIDATE_START_MS, ENDED_TURN_TIMEOUT_MS, Interruption, isEcho, meaningful } from "../voice/interruption.ts";
import { SpeechPlayback } from "../voice/playback.ts";
import { bargeInPhase, echoCancellationFor } from "../voice/policy.ts";
import { AGENT_AUDIO, HUMAN_AUDIO, parseRoomFrame } from "../voice/protocol.ts";
import { normalizeForTts, SpeechChunker } from "../voice/speech-text.ts";
import { isTransient, PendingTranscripts, voiceMessage } from "../voice/transcripts.ts";
import { bridge, createSafeWsDispatcher, truncateCloseReason } from "../voice.ts";

function deferred<T = void>(): {
	readonly promise: Promise<T>;
	readonly resolve: (value: T | PromiseLike<T>) => void;
	readonly reject: (reason?: unknown) => void;
} {
	let resolve!: (value: T | PromiseLike<T>) => void;
	let reject!: (reason?: unknown) => void;
	const promise = new Promise<T>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

describe("voice/protocol.ts", () => {
	it("decodes even- and odd-length ID binary audio frames with proper PCM alignment", () => {
		// Even ID length ("ab" -> headerEnd=4, no padding)
		const even = new Uint8Array([AGENT_AUDIO, 2, 97, 98, 0x10, 0x20, 0x30, 0x40]);
		const decEven = parseRoomFrame(even);
		assert.ok(decEven);
		assert.equal(decEven.kind, AGENT_AUDIO);
		assert.equal(decEven.id, "ab");
		assert.deepEqual([...decEven.pcm], [0x10, 0x20, 0x30, 0x40]);
		assert.equal(decEven.pcm.buffer, even.buffer, "parseRoomFrame must return a zero-copy subarray");

		// Odd ID length ("abc" -> headerEnd=5, 1 padding byte -> pcmOffset=6)
		const odd = new Uint8Array([HUMAN_AUDIO, 3, 97, 98, 99, 0x00, 0xaa, 0xbb]);
		const decOdd = parseRoomFrame(odd);
		assert.ok(decOdd);
		assert.equal(decOdd.kind, HUMAN_AUDIO);
		assert.equal(decOdd.id, "abc");
		assert.deepEqual([...decOdd.pcm], [0xaa, 0xbb]);
		assert.equal(decOdd.pcm.buffer, odd.buffer, "parseRoomFrame must return a zero-copy subarray");
	});

	it("rejects truncated frames safely", () => {
		assert.equal(parseRoomFrame(new Uint8Array([])), undefined);
		assert.equal(parseRoomFrame(new Uint8Array([AGENT_AUDIO])), undefined);
		assert.equal(parseRoomFrame(new Uint8Array([AGENT_AUDIO, 5, 65, 66])), undefined);
	});
});

describe("voice/policy.ts & voice/answers.ts", () => {
	it("maps detector phase and switches echo cancellation off for headphones", () => {
		assert.equal(bargeInPhase({ hearing: true, playing: true }), "hearing");
		assert.equal(bargeInPhase({ hearing: false, playing: true }), "speaking");
		assert.equal(bargeInPhase({ hearing: false, playing: false }), "listening");

		assert.equal(
			echoCancellationFor([{ kind: "audiooutput", deviceId: "default", label: "Built-in Speakers" }]),
			true,
		);
		assert.equal(echoCancellationFor([{ kind: "audiooutput", deviceId: "default", label: "AirPods Pro" }]), false);
		assert.equal(echoCancellationFor([{ kind: "audiooutput", deviceId: "1", label: "USB Kopfhörer" }]), false);
		assert.equal(echoCancellationFor([]), true);
	});

	it("extracts committed and streaming assistant answers with closed-on-tool detection", () => {
		const view = {
			entries: [
				{
					id: 1,
					model: [{ role: "assistant", timestamp: 100, content: [{ type: "text", text: "Hello!" }] }],
				},
			],
			docs: {
				"pi.live": {
					generation: {
						message: {
							role: "assistant",
							timestamp: 200,
							content: [
								{ type: "text", text: "Building now." },
								{ type: "toolCall", id: "t1", name: "make", arguments: {} },
							],
						},
					},
				},
			},
		} as unknown as ConversationView;

		const list = responses(view);
		assert.equal(list.length, 2);
		assert.deepEqual(list[0], { key: "100", text: "Hello!", done: true, closed: false, entry: 1 });
		assert.deepEqual(list[1], { key: "200", text: "Building now.", done: false, closed: true });
	});
});

describe("voice/interruption.ts", () => {
	it("filters fillers and detects 3+ word and CJK speaker echoes without blocking short replies", () => {
		assert.equal(meaningful("uhm... hmm"), false);
		assert.equal(meaningful("build a space game"), true);
		assert.equal(meaningful("猫"), true);
		assert.equal(isEcho("let us build a space game", ["Let us build a space game together!"]), true);
		assert.equal(isEcho("stop now", ["Stop now please"]), false);

		// Japanese echo detection (exact substring + slight ASR variation) vs genuine short/new requests
		const jaRobot = ["新しい宇宙ゲームを作ろう！星を集めてね。"];
		assert.equal(isEcho("宇宙ゲームを作ろう", jaRobot), true);
		assert.equal(isEcho("新しい宇宙ゲームをつくろう", jaRobot), true);
		assert.equal(isEcho("止めて", jaRobot), false);
		assert.equal(isEcho("ストップ", jaRobot), false);
		assert.equal(isEcho("宇宙ゲームをもっと速くして", jaRobot), false);
	});

	it("recovers cleanly from a missed final after speech_end and on STT error", () => {
		let clock = 5000;
		const intr = new Interruption({
			state: () => ({ busy: false, speaking: false, chatMode: false, agentName: "Byte", said: () => [] }),
			cutSpeech: () => {},
			stopRun: () => {},
			dropStream: () => {},
			log: () => {},
			now: () => clock,
		});

		// Turn 1: cough/noise gets speech_start -> speech_end with NO final
		intr.speechStart();
		intr.speechEnd();
		assert.equal(intr.hasOpenTurns, true);

		// Turn 2: real speech arrives and produces final (temporarily buffered while turn 1 is open)
		clock += 500;
		intr.speechStart();
		intr.speechEnd();
		assert.deepEqual(intr.final("build a racing game"), { text: undefined, stopped: false });
		assert.equal(intr.hasOpenTurns, true);

		// After ENDED_TURN_TIMEOUT_MS, tick() expires the stale ended turn and flushes buffered text
		clock += ENDED_TURN_TIMEOUT_MS - 1;
		assert.deepEqual(intr.tick(), { text: undefined, stopped: false });
		clock += 1;
		assert.deepEqual(intr.tick(), { text: "build a racing game", stopped: false });
		assert.equal(intr.hasOpenTurns, false);

		// STT error drops an unfinalized open turn so subsequent transcripts deliver immediately
		intr.speechStart();
		assert.deepEqual(intr.error(), { text: undefined, stopped: false });
		assert.equal(intr.hasOpenTurns, false);
		intr.speechStart();
		assert.deepEqual(intr.final("add turbo boost"), { text: "add turbo boost", stopped: false });
	});

	it("drops silent barge-in candidates after CANDIDATE_START_MS and joins overlapping finals", () => {
		let clock = 1000;
		let dropped = 0;
		let cuts = 0;
		let stops = 0;
		const intr = new Interruption({
			state: () => ({
				busy: true,
				speaking: true,
				chatMode: false,
				agentName: "Byte",
				said: () => ["Welcome to Star Hopper"],
			}),
			cutSpeech: () => {
				cuts++;
			},
			stopRun: () => {
				stops++;
			},
			dropStream: () => {
				dropped++;
			},
			log: () => {},
			now: () => clock,
		});

		intr.trigger();
		assert.equal(intr.pending, true);
		clock += CANDIDATE_START_MS - 1;
		intr.tick();
		assert.equal(dropped, 0);
		clock += 2;
		intr.tick();
		assert.equal(dropped, 1);
		assert.equal(intr.pending, false);

		// Two back-to-back utterances merge into one message, cutting TTS without aborting build
		intr.speechStart();
		intr.interim("make the ship faster");
		assert.equal(cuts, 1);
		assert.equal(stops, 0);
		intr.speechStart();
		assert.deepEqual(intr.final("make the ship faster"), { text: undefined, stopped: false });
		assert.deepEqual(intr.final("and add purple lasers"), {
			text: "make the ship faster and add purple lasers",
			stopped: false,
		});

		// Explicit stop command aborts the active build run
		intr.speechStart();
		intr.interim("stop");
		assert.equal(stops, 1);
	});
});

describe("voice/transcripts.ts", () => {
	it("delivers transcripts sequentially with stable requestId across transient retries without aborting active builds", async () => {
		const seen: Array<{ text: string; requestId: string }> = [];
		let failOnce = true;
		let stopCalls = 0;
		const errors: string[] = [];
		const delivered = deferred<void>();
		const queue = new PendingTranscripts({
			target: () => ({
				async send(text, requestId) {
					seen.push({ text, requestId });
					if (failOnce) {
						failOnce = false;
						throw new Error("temporary network hiccup");
					}
					delivered.resolve();
				},
				async stop() {
					stopCalls += 1;
					return { restored: ["earlier idea"] };
				},
			}),
			busy: () => true,
			log: () => {},
			onError: (msg) => errors.push(msg),
			onChange: () => {},
			retryMs: 5,
		});

		assert.equal(isTransient(new Error("timeout")), true);
		assert.equal(isTransient({ nonTransient: true }), false);
		assert.deepEqual(voiceMessage("hi", false), { text: "hi", interrupts: false });

		const msg = voiceMessage("make a dragon game", false);
		queue.push(msg.text, msg.interrupts);
		await delivered.promise;
		await queue.flush();
		assert.equal(errors.length, 0);
		assert.equal(stopCalls, 0, "normal spoken utterance must steer instead of calling stop()");
		assert.equal(queue.size, 0);
		assert.equal(seen.length, 2);
		assert.equal(seen[0]!.requestId, seen[1]!.requestId);
		assert.equal(seen[1]!.text, "make a dragon game");
	});

	it("cancels in-flight stopping() and pending drain items cleanly on clear()", async () => {
		const stopGate = deferred<{ readonly restored: readonly string[] }>();
		const sent: string[] = [];
		const queue = new PendingTranscripts({
			target: () => ({
				async send(text) {
					sent.push(text);
				},
				async stop() {
					return { restored: [] };
				},
			}),
			busy: () => false,
			log: () => {},
			onError: () => {},
			onChange: () => {},
			carryMs: 10,
		});

		queue.stopping(stopGate.promise);
		queue.push("stale utterance", false);
		queue.clear();
		stopGate.resolve({ restored: ["stale restored"] });
		await queue.flush();
		assert.deepEqual(sent, [], "cleared transcripts and stale stopping() restores must not be delivered");
		assert.equal(queue.size, 0);
	});
});

describe("voice/speech-text.ts responseSpeed & ttsStepsForQuality", () => {
	it("respects fast, balanced, and sentence chunking modes across DE and JA without splitting decimals", () => {
		const deText = "Super Idee, ich baue dir ein schnelles Raumschiff mit 1,5 Sekunden Boost!";
		const fast = new SpeechChunker("de", "fast");
		assert.deepEqual(fast.feed("Super Idee, ich baue"), ["Super Idee,"]);
		assert.deepEqual(fast.flush(deText), ["ich baue dir ein schnelles Raumschiff mit 1,5 Sekunden Boost!"]);

		const balanced = new SpeechChunker("de", "balanced");
		// "Super Idee," is only 11 chars (< 28), so balanced waits for full sentence
		assert.deepEqual(balanced.feed("Super Idee, ich baue"), []);
		assert.deepEqual(balanced.flush(deText), [deText]);

		const sentence = new SpeechChunker("de", "sentence");
		assert.deepEqual(sentence.feed("Das ist eine richtig coole Idee, lass uns starten"), []);
		assert.deepEqual(sentence.flush(deText), [deText]);

		// Never splits on German decimal comma ("1,5")
		const dec = new SpeechChunker("de", "fast");
		assert.deepEqual(dec.feed("Der Turbo dauert 1,5 Sekunden"), []);

		// Japanese early clause on 、
		const jaFast = new SpeechChunker("ja", "fast");
		assert.deepEqual(jaFast.feed("いいアイデアだね、すぐ作ろう"), ["いいアイデアだね、"]);

		assert.equal(ttsStepsForQuality("fast"), 3);
		assert.equal(ttsStepsForQuality("balanced"), 4);
		assert.equal(ttsStepsForQuality("high"), 5);
		assert.equal(ttsStepsForQuality(undefined), 5);

		// Default profile prioritizes natural complete sentences, full TTS quality, and no double-talking fillers
		assert.equal(DEFAULT_VOICE_PROFILE.responseSpeed, "sentence");
		assert.equal(DEFAULT_VOICE_PROFILE.ttsQuality, "high");
		assert.equal(DEFAULT_VOICE_PROFILE.instantReactions, false);

		// Default SpeechChunker must NOT split mid-sentence at commas
		const defaultChunker = new SpeechChunker("de");
		assert.deepEqual(defaultChunker.feed("Alles klar, ich baue dir sofort ein Spiel"), []);
		assert.deepEqual(defaultChunker.flush("Alles klar, ich baue dir sofort ein Spiel!"), [
			"Alles klar, ich baue dir sofort ein Spiel!",
		]);

		// FIRST_CLAUSE_END must stay strictly before the first SENTENCE_END (no multi-sentence TTFA inversion)
		const fastMulti = new SpeechChunker("en", "fast");
		assert.deepEqual(fastMulti.feed("I built your game! Use arrows! Collect stars, and dodge meteors!"), [
			"I built your game!",
			"Use arrows!",
		]);
		assert.deepEqual(fastMulti.flush("I built your game! Use arrows! Collect stars, and dodge meteors!"), [
			"Collect stars, and dodge meteors!",
		]);
		const jaFastMulti = new SpeechChunker("ja", "fast");
		assert.deepEqual(jaFastMulti.feed("やったね！宇宙ゲームを作ったよ！星を集めて、クリアしよう！"), [
			"やったね！",
			"宇宙ゲームを作ったよ！",
		]);

		// Streaming repeated exclamation / closing Japanese quotes must not emit orphan punctuation
		const excl = new SpeechChunker("en", "sentence");
		assert.deepEqual(excl.feed("Awesome!"), []);
		assert.deepEqual(excl.feed("Awesome!!"), []);
		assert.deepEqual(excl.flush("Awesome!!"), ["Awesome!!"]);
		const jaQuote = new SpeechChunker("ja", "sentence");
		assert.deepEqual(jaQuote.feed("「すごい！"), []);
		assert.deepEqual(jaQuote.feed("「すごい！」"), []);
		assert.deepEqual(jaQuote.flush("「すごい！」"), ["「すごい！」"]);

		// Spaced German abbreviations ("z. B.", "d. h.", "u. a."), German ordinals ("1."), and Spanish abbreviations
		const deAbbrev = new SpeechChunker("de", "sentence");
		const deSample = "Wir können z. B. im 1. Level d. h. u. a. Sterne sammeln! Los gehts!";
		const deOut = deAbbrev.feed(deSample);
		assert.deepEqual(deOut, ["Wir können z. B. im 1. Level d. h. u. a. Sterne sammeln!"]);
		assert.ok(normalizeForTts(deOut[0]!, { language: "de" }).includes("zum Beispiel"));
		assert.ok(normalizeForTts(deOut[0]!, { language: "de" }).includes("das heißt"));

		const esAbbrev = new SpeechChunker("es", "sentence");
		assert.deepEqual(esAbbrev.feed("Hola Sr. Robot y Sra. Luna, p. ej. Ud. puede saltar! Vamos!"), [
			"Hola Sr. Robot y Sra. Luna, p. ej. Ud. puede saltar!",
		]);

		// User spokenRobotName & ttsDictionary overrides must never be clobbered by DE_GAMING_GLOSSARY
		const customDe = normalizeForTts("Hey Robo, neues Power-Up im Space!", {
			language: "de",
			robotName: "Robo",
			spokenRobotName: "Space Bot",
			dictionary: [{ locale: "de", pattern: "Power-Up", replacement: "Super-Bonus" }],
		});
		assert.equal(customDe, "Hey Space Bot, neues Super-Bonus im Späis!");
	});
});

describe("voice/engine.ts room config, multi-tab leader election & lifecycle", () => {
	it("handles config resets, multi-tab token stripping, closed answers, CONNECTING buffering, permanent close, and rebind", async () => {
		let nextWsWaiter: ((ws: FakeWebSocket) => void) | undefined;
		const waitForSocket = () =>
			new Promise<FakeWebSocket>((resolve) => {
				nextWsWaiter = resolve;
			});

		class FakeWebSocket {
			static readonly CONNECTING = 0;
			static readonly OPEN = 1;
			static readonly CLOSING = 2;
			static readonly CLOSED = 3;
			static instances: FakeWebSocket[] = [];
			readonly OPEN = 1;
			readyState = 1;
			binaryType = "arraybuffer";
			sent: string[] = [];
			closed = false;
			onopen: (() => void) | null = null;
			onmessage: ((ev: { data: string | ArrayBuffer }) => void) | null = null;
			onerror: (() => void) | null = null;
			onclose: ((ev: { code: number; reason: string }) => void) | null = null;
			readonly url: string;
			constructor(url: string) {
				this.url = url;
				FakeWebSocket.instances.push(this);
				const cb = nextWsWaiter;
				nextWsWaiter = undefined;
				cb?.(this);
			}
			send(data: string) {
				this.sent.push(data);
			}
			close() {
				this.closed = true;
				this.readyState = 3;
			}
			emit(msg: unknown) {
				this.onmessage?.({ data: JSON.stringify(msg) });
			}
			emitClose(code: number, reason = "") {
				this.readyState = 3;
				this.onclose?.({ code, reason });
			}
		}

		const prevWs = globalThis.WebSocket;
		const prevLoc = (globalThis as { location?: unknown }).location;
		(globalThis as { WebSocket: unknown }).WebSocket = FakeWebSocket;
		(globalThis as { location: unknown }).location = { origin: "https://example.test" };
		try {
			// Case 1: Owner connects before producer is ready; config sends explicit resets when clearing overrides.
			let producerReady = false;
			let cfgState: {
				engine: string;
				voice: string;
				speed: number;
				language: string;
				sttEngine?: "auto" | "parakeet" | "tinyasr";
			} = {
				engine: "supertonic",
				voice: "supertonic-F2",
				speed: 1,
				language: "de",
			};
			const ws1Ready = waitForSocket();
			const engine = new VoiceEngine(
				{ address: async () => "/x/arcade.gamelab/voice/room/ws/r1" },
				() => undefined,
				() => ({ ...cfgState, ttsQuality: "high" }),
				() => {},
				() => producerReady,
			);
			engine.startSpeakerOnly();
			const ws = await ws1Ready;
			ws.emit({
				type: "welcome",
				room: "p2-arcade-r1",
				you: { id: "p1", name: "Kid", role: "owner", connections: 1, connectionId: "c1" },
				members: [{ id: "p1", name: "Kid", role: "owner", connections: 1 }],
				tts: { engine: "supertonic", voice: "supertonic-F1", speed: null, language: "en" },
				current: null,
				micSampleRate: 16000,
			});

			const configs1 = ws.sent.map((s) => JSON.parse(s)).filter((m) => m.type === "config");
			assert.equal(configs1.length, 1);
			assert.deepEqual(configs1[0], {
				type: "config",
				engine: "supertonic",
				voice: "supertonic-F2",
				speed: 1,
				language: "de",
				ttsSteps: 5,
			});

			// Rebinding does not spam identical config; clearing prior overrides sends explicit empty/auto resets.
			producerReady = true;
			engine.rebind();
			assert.equal(ws.sent.length, 1);
			cfgState = { engine: "", voice: "", speed: 1, language: "es", sttEngine: "tinyasr" };
			engine.voiceChanged();
			cfgState = { engine: "", voice: "", speed: 1, language: "es", sttEngine: "auto" };
			engine.voiceChanged();
			const configs2 = ws.sent.map((s) => JSON.parse(s)).filter((m) => m.type === "config");
			assert.equal(configs2.length, 3);
			assert.equal(configs2[1].engine, "");
			assert.equal(configs2[1].voice, "");
			assert.equal(configs2[1].sttEngine, "tinyasr");
			assert.equal(configs2[2].sttEngine, "auto");

			// Muting speaker in speaker-only mode closes the idle socket cleanly.
			engine.setSpeechOutputEnabled(false);
			assert.equal(ws.closed, true);
			engine.stop();

			// Case 2: Read-only guest must never send config.
			const guestWsReady = waitForSocket();
			const guestEngine = new VoiceEngine(
				{ address: async () => "/x/arcade.gamelab/voice/room/ws/r1" },
				() => undefined,
				() => ({ engine: "supertonic", voice: "supertonic-F2", speed: 1, language: "de" }),
				() => {},
				() => false,
			);
			guestEngine.startSpeakerOnly();
			const guestWs = await guestWsReady;
			guestWs.emit({
				type: "welcome",
				room: "p2-arcade-r1",
				you: { id: "p2", name: "Viewer", role: "guest", connections: 1, connectionId: "c2" },
				members: [{ id: "p2", name: "Viewer", role: "guest", connections: 1 }],
				tts: { engine: "supertonic", voice: "supertonic-F1", speed: null, language: "en" },
				current: null,
				micSampleRate: 16000,
			});
			assert.equal(guestWs.sent.length, 0);
			guestEngine.stop();

			// Case 3: Streaming answer that commits with drifted timestamp speaks once; closed tool turn flushes & clears;
			// sentences queued while CONNECTING flush on welcome; rebind resets baseline and stops prior watcher.
			let onViewA: ((v: ConversationView | null) => void) | undefined;
			let onViewB: ((v: ConversationView | null) => void) | undefined;
			let viewAStopped = 0;
			const viewAWatched = deferred<void>();
			const viewBWatched = deferred<void>();
			const makeWatchable = (
				setCb: (fn: (v: ConversationView | null) => void) => void,
				onReady: () => void,
				onStop?: () => void,
			) => ({
				value: { entries: [], docs: {} } as unknown as ConversationView,
				watch: async () => ({
					value: { entries: [], docs: {} } as unknown as ConversationView,
					start: (cb: (msg: { kind: "value"; value: ConversationView | null }) => Promise<void>) => {
						setCb((v) => void cb({ kind: "value", value: v }));
						onReady();
					},
					stop: () => {
						onStop?.();
					},
				}),
			});
			const viewA = makeWatchable(
				(fn) => {
					onViewA = fn;
				},
				() => viewAWatched.resolve(),
				() => {
					viewAStopped += 1;
				},
			);
			const viewB = makeWatchable(
				(fn) => {
					onViewB = fn;
				},
				() => viewBWatched.resolve(),
			);
			let activeView = viewA;
			const sentToChat: string[] = [];
			const dedupWsReady = waitForSocket();
			const dedupEngine = new VoiceEngine(
				{ address: async () => "/x/arcade.gamelab/voice/room/ws/r1" },
				() => ({
					view: activeView as unknown as import("../voice/engine.ts").VoiceChat["view"],
					chatMode: false,
					agentName: "Byte",
					run: (async (fn: (ctx: typeof BACKGROUND_CONTEXT) => Promise<unknown>) => ({
						kind: "ok",
						value: await fn(BACKGROUND_CONTEXT),
					})) as unknown as import("../voice/engine.ts").VoiceChat["run"],
					send: async (text) => {
						sentToChat.push(text);
					},
					stop: async () => ({ restored: [] }),
				}),
				() => ({ engine: "supertonic", voice: "supertonic-F2", speed: 1, language: "de" }),
				() => {},
				() => true,
			);
			dedupEngine.startSpeakerOnly();
			const dedupWs = await dedupWsReady;
			await viewAWatched.promise;
			// Simulate sentence arriving while socket is still CONNECTING -> must buffer and flush on welcome!
			dedupWs.readyState = FakeWebSocket.CONNECTING;
			onViewA?.({
				entries: [],
				docs: {
					"pi.live": {
						run: {},
						generation: {
							message: {
								role: "assistant",
								timestamp: 1001,
								content: [{ type: "text", text: "Cool! Ich baue dir ein Spiel!" }],
							},
						},
					},
				},
			} as unknown as ConversationView);
			assert.equal(dedupWs.sent.length, 0, "must buffer speak while CONNECTING");
			dedupWs.readyState = FakeWebSocket.OPEN;
			dedupWs.emit({
				type: "welcome",
				room: "p2-arcade-r1",
				you: { id: "p1", name: "Kid", role: "owner", connections: 1, connectionId: "c3" },
				members: [{ id: "p1", name: "Kid", role: "owner", connections: 1 }],
				tts: { engine: "supertonic", voice: "supertonic-F1", speed: null, language: "en" },
				current: null,
				micSampleRate: 16000,
			});
			// Committed entry arrives with drifted timestamp 1002 and identical text
			onViewA?.({
				entries: [
					{
						id: 5,
						model: [
							{
								role: "assistant",
								timestamp: 1002,
								content: [{ type: "text", text: "Cool! Ich baue dir ein Spiel!" }],
							},
						],
					},
				],
				docs: {},
			} as unknown as ConversationView);
			const speaks = dedupWs.sent.map((s) => JSON.parse(s)).filter((m) => m.type === "speak");
			assert.equal(speaks.length, 2, "Should speak the two short sentences exactly once (not four times)");

			// Rebind to brand-new conversation (entry id restarts at 0): must reset baseline and stop old watcher!
			activeView = viewB;
			dedupEngine.rebind();
			await viewBWatched.promise;
			assert.equal(viewAStopped, 1, "rebind must stop the previous conversation watcher");
			onViewB?.({
				entries: [
					{
						id: 0,
						model: [{ role: "assistant", timestamp: 2000, content: [{ type: "text", text: "Neuer Tag!" }] }],
					},
				],
				docs: {},
			} as unknown as ConversationView);
			const speaksAfterRebind = dedupWs.sent.map((s) => JSON.parse(s)).filter((m) => m.type === "speak");
			assert.equal(
				speaksAfterRebind.length,
				3,
				"entry id 0 in new conversation must not be skipped by old baseline",
			);

			// Closed tool-call reply deletes chunker immediately (never deadlocks speaking during long tool JSON)
			onViewB?.({
				entries: [],
				docs: {
					"pi.live": {
						run: {},
						generation: {
							message: {
								role: "assistant",
								timestamp: 2050,
								content: [
									{ type: "text", text: "Speichere jetzt!" },
									{ type: "toolCall", id: "t1", name: "save_game", arguments: {} },
								],
							},
						},
					},
				},
			} as unknown as ConversationView);
			const speaksOnClosed = dedupWs.sent.map((s) => JSON.parse(s)).filter((m) => m.type === "speak");
			assert.equal(speaksOnClosed.length, 4);
			assert.equal(speaksOnClosed[3].text, "Speichere jetzt!");
			dedupWs.emit({ type: "tts_done", id: speaksOnClosed[3].id, cancelled: false });

			// setPlaying(true) blocks unmuting while a game is open
			dedupEngine.setPlaying(true);
			dedupEngine.setMuted(false);
			assert.equal(dedupEngine.muted, true, "must stay muted while playing");
			dedupEngine.setPlaying(false);

			// Permanent WS close (4403) enters error phase AND delivers held finalized transcripts from interruption.reset()
			dedupWs.emit({ type: "speech_start" });
			dedupWs.emit({ type: "speech_start" });
			dedupWs.emit({ type: "final", text: "held before disconnect", ms: 10 });
			dedupWs.emitClose(4403, "Forbidden");
			assert.equal(dedupEngine.phase, "error");
			await Promise.resolve();
			assert.deepEqual(sentToChat, ["held before disconnect"]);
			dedupEngine.stop();

			// Case 4: Multi-tab BroadcastChannel strips per-call ?token=... query so tabs share leader election
			const prevBc = (globalThis as { BroadcastChannel?: unknown }).BroadcastChannel;
			const channels: FakeChannel[] = [];
			class FakeChannel {
				readonly name: string;
				onmessage: ((ev: { data: unknown }) => void) | null = null;
				constructor(name: string) {
					this.name = name;
					channels.push(this);
				}
				postMessage(data: unknown) {
					for (const ch of channels) {
						if (ch !== this && ch.name === this.name) ch.onmessage?.({ data });
					}
				}
				close() {
					const idx = channels.indexOf(this);
					if (idx >= 0) channels.splice(idx, 1);
				}
			}
			(globalThis as { BroadcastChannel: unknown }).BroadcastChannel = FakeChannel;
			try {
				let onViewTab1: ((v: ConversationView | null) => void) | undefined;
				const tab1Watched = deferred<void>();
				const mkChat = (setCb: (fn: (v: ConversationView | null) => void) => void) => ({
					view: {
						value: { entries: [], docs: {} } as unknown as ConversationView,
						watch: async () => ({
							value: { entries: [], docs: {} } as unknown as ConversationView,
							start: (cb: (msg: { kind: "value"; value: ConversationView | null }) => Promise<void>) => {
								setCb((v) => void cb({ kind: "value", value: v }));
								tab1Watched.resolve();
							},
							stop: () => {},
						}),
					} as unknown as import("../voice/engine.ts").VoiceChat["view"],
					chatMode: false,
					agentName: "Byte",
					run: (async (fn: (ctx: typeof BACKGROUND_CONTEXT) => Promise<unknown>) => ({
						kind: "ok",
						value: await fn(BACKGROUND_CONTEXT),
					})) as unknown as import("../voice/engine.ts").VoiceChat["run"],
					send: async () => {},
					stop: async () => ({ restored: [] }),
				});
				const wsTab1Ready = waitForSocket();
				const tab1 = new VoiceEngine(
					{ address: async () => "/x/arcade.gamelab/voice/room/ws/r-multi?token=secret-tab-1#frag" },
					() =>
						mkChat((fn) => {
							onViewTab1 = fn;
						}),
					() => ({ engine: "supertonic", voice: "supertonic-F2", speed: 1, language: "de" }),
					() => {},
					() => true,
				);
				tab1.startSpeakerOnly();
				const ws1 = await wsTab1Ready;
				await tab1Watched.promise;

				const wsTab2Ready = waitForSocket();
				const tab2 = new VoiceEngine(
					{ address: async () => "/x/arcade.gamelab/voice/room/ws/r-multi?token=secret-tab-2" },
					() => undefined,
					() => ({ engine: "supertonic", voice: "supertonic-F2", speed: 1, language: "de" }),
					() => {},
					() => true,
				);
				tab2.startSpeakerOnly();
				await wsTab2Ready;

				assert.equal(channels.length, 2);
				assert.equal(channels[0]!.name, "arcade-gamelab-voice:/x/arcade.gamelab/voice/room/ws/r-multi");
				assert.equal(channels[1]!.name, channels[0]!.name, "both tabs must join the same token-stripped channel");
				assert.ok(
					!channels[0]!.name.includes("secret-tab"),
					"signed token must never appear in BroadcastChannel name",
				);

				// Yielded background tab must stay silent on both new replies AND room tts_start broadcasts
				onViewTab1?.({
					entries: [
						{
							id: 2,
							model: [{ role: "assistant", timestamp: 2001, content: [{ type: "text", text: "Hallo!" }] }],
						},
					],
					docs: {},
				} as unknown as ConversationView);
				ws1.emit({
					type: "tts_start",
					id: "2001-0",
					engine: "supertonic",
					voice: "supertonic-F2",
					sampleRate: 24000,
				});
				const tab1Speaks = ws1.sent.map((s) => JSON.parse(s)).filter((m) => m.type === "speak");
				assert.equal(tab1Speaks.length, 0, "Background tab must stay silent after newer tab claims leadership");
				assert.notEqual(tab1.phase, "speaking", "Yielded tab must ignore tts_start broadcasts");
				tab1.stop();
				tab2.stop();
			} finally {
				(globalThis as { BroadcastChannel?: unknown }).BroadcastChannel = prevBc;
			}
		} finally {
			(globalThis as { WebSocket: unknown }).WebSocket = prevWs;
			(globalThis as { location: unknown }).location = prevLoc;
		}
	});
});

describe("voice/barge-in.ts broadband echo, preroll & upsampling", () => {
	it("suppresses broadband speech-like echo at non-multiple-of-32 lag (811) with DC offset, freezes floor during TTS, and upsamples <16 kHz cleanly", () => {
		const detector = new BargeInDetector(16000, 0.62, 3);
		const quiet = new Float32Array(320);
		const quietPcm = new Int16Array(320);
		for (let f = 0; f < 5; f++) detector.observeMic(quiet, 16000, quietPcm, "listening", false);
		const floorBeforeTts = detector.floor;

		// Generate deterministic broadband speech-like noise (not periodic) and feed playback reference
		let seed = 0x12345678;
		const nextRand = () => {
			seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
			return (seed / 0xffffffff) * 2 - 1;
		};
		const totalRef = 4800;
		const ref = new Float32Array(totalRef);
		let lp = 0;
		for (let i = 0; i < totalRef; i++) {
			// 1-pole low-pass filtered broadband noise (~speech spectral tilt, narrow autocorrelation peak)
			lp = lp * 0.65 + nextRand() * 0.35;
			ref[i] = lp * 0.25;
		}
		detector.handlePlaybackAudio(ref, 16000);

		// Echo arrives delayed by 811 samples (not a multiple of 32!) plus +0.04 DC bias
		const lag = 811;
		const frameLen = 320;
		for (let f = 0; f < 5; f++) {
			const start = totalRef - lag - frameLen;
			const mic = new Float32Array(frameLen);
			const pcm = new Int16Array(frameLen);
			for (let i = 0; i < frameLen; i++) {
				const s = ref[start + i]! * 0.6 + 0.04;
				mic[i] = s;
				pcm[i] = Math.round(Math.max(-1, Math.min(1, s)) * 32767);
			}
			const res = detector.observeMic(mic, 16000, pcm, "speaking", true);
			assert.equal(res.triggered, false, "broadband echo at lag 811 must not trigger false barge-in");
		}
		assert.equal(detector.floor, floorBeforeTts, "noise floor must remain frozen while ttsSpeaking");

		// Uncorrelated broadband speech triggers barge-in and drains <= 300 ms (4800 samples) preroll, zeroed on drain
		let prerollLen = 0;
		for (let f = 0; f < 4; f++) {
			const speech = new Float32Array(frameLen);
			const pcm = new Int16Array(frameLen);
			for (let i = 0; i < frameLen; i++) {
				const s = nextRand() * 0.15;
				speech[i] = s;
				pcm[i] = Math.round(s * 32767);
			}
			const res = detector.observeMic(speech, 16000, pcm, "speaking", true);
			if (res.triggered) {
				prerollLen = res.preroll?.length ?? 0;
				break;
			}
		}
		assert.ok(prerollLen > 0 && prerollLen <= 4800, `expected 0 < preroll <= 4800, got ${prerollLen}`);

		// Upsampling 8 kHz -> 16 kHz across chunks interpolates linearly across chunk boundaries without duplicating sample
		const up = new Pcm16kResampler();
		const chunk1 = new Float32Array([0.0, 0.2, 0.4, 0.6]);
		const chunk2 = new Float32Array([0.8, 0.6, 0.4, 0.2]);
		const out1 = up.push(chunk1, 8000);
		const out2 = up.push(chunk2, 8000);
		// Midpoint between chunk1[3]=0.6 and chunk2[0]=0.8 must be ~0.7 (not duplicated 0.6!)
		const boundarySample = out2[0]! / 32767;
		assert.equal(out1.length, 7);
		assert.ok(Math.abs(boundarySample - 0.7) < 0.02, `expected ~0.7 across boundary, got ${boundarySample}`);
	});
});

describe("voice/playback.ts, voice/instant-cache.ts & voice.ts helpers", () => {
	it("resets sentence-gap prebuffer without underrun penalty, stops sources on cancel, and guards invalid sample rates", async () => {
		const stoppedSources: number[] = [];
		let lastSource: { onended: (() => void) | null } | undefined;
		let nowSec = 1.0;
		class FakeAudioContext {
			state: AudioContextState = "running";
			onstatechange: (() => void) | null = null;
			get currentTime() {
				return nowSec;
			}
			destination = { connect() {}, disconnect() {} };
			async resume() {}
			async close() {
				this.state = "closed";
			}
			createGain() {
				return {
					gain: {
						value: 1,
						cancelScheduledValues() {},
						setValueAtTime() {},
						linearRampToValueAtTime() {},
					},
					connect() {},
					disconnect() {},
				};
			}
			createBiquadFilter() {
				return { type: "highpass", frequency: { value: 0 }, connect() {}, disconnect() {} };
			}
			createDynamicsCompressor() {
				return {
					threshold: { value: 0 },
					knee: { value: 0 },
					ratio: { value: 0 },
					attack: { value: 0 },
					release: { value: 0 },
					connect() {},
					disconnect() {},
				};
			}
			createScriptProcessor() {
				return { onaudioprocess: null, connect() {}, disconnect() {} };
			}
			createBuffer(_ch: number, frames: number, rate: number) {
				const data = new Float32Array(frames);
				return {
					sampleRate: rate,
					length: frames,
					duration: frames / rate,
					getChannelData: () => data,
				};
			}
			createBufferSource() {
				let onendedCb: (() => void) | null = null;
				const src = {
					buffer: null as unknown,
					connect() {},
					disconnect() {},
					start() {},
					stop() {
						stoppedSources.push(1);
					},
					get onended() {
						return onendedCb;
					},
					set onended(cb: (() => void) | null) {
						onendedCb = cb;
					},
				};
				lastSource = src;
				return src;
			}
		}

		const prevAudioCtx = (globalThis as { AudioContext?: unknown }).AudioContext;
		(globalThis as { AudioContext: unknown }).AudioContext = FakeAudioContext;
		try {
			const logs: string[] = [];
			const pb = new SpeechPlayback({
				log: (m) => logs.push(m),
				setMicInputBlockedUntil: () => {},
				onSpeakingChange: () => {},
				onPlaybackAudio: () => {},
				onStalled: () => {},
				onContextState: () => {},
			});
			pb.startPcmStream(24000);
			// Invalid sample rates are safely ignored instead of throwing RangeError/NotSupportedError
			pb.pushPcmAudio(new Uint8Array(64), 0);
			pb.pushPcmAudio(new Uint8Array(64), 999_999);
			pb.pushPcmAudio(new Uint8Array(4800), 24000);
			const finishPromise = pb.finishPcmStream();
			// Barge-in cancel must stop active sources AND resolve finishPcmStream()
			pb.cancelSpeechForBargeIn();
			await finishPromise;
			assert.equal(stoppedSources.length, 1);

			// Sentence gap with activeSources === 0 must reset prebuffer without incrementing underruns
			pb.startPcmStream(24000);
			const fakeBuf = { sampleRate: 24000, length: 2400, duration: 0.1 } as AudioBuffer;
			pb.pushAudioBuffer(fakeBuf);
			lastSource?.onended?.(); // First sentence finished cleanly (activeSources === 0)
			nowSec += 5.0; // Long inter-sentence pause
			pb.pushAudioBuffer(fakeBuf);
			pb.close();
			assert.ok(!logs.some((l) => l.includes("playback underrun")));
		} finally {
			(globalThis as { AudioContext?: unknown }).AudioContext = prevAudioCtx;
		}
	});

	it("guards InstantVoiceCache against stale decode races, undefined Promise.any exits, and small compressed clips", async () => {
		const prevFetch = globalThis.fetch;
		const decodeGate = deferred<AudioBuffer>();
		let fetchCall = 0;
		globalThis.fetch = (async () => {
			fetchCall += 1;
			if (fetchCall === 1) return new Response(null, { status: 503 });
			// 256-byte valid compressed clip (> 128 byte floor, < old 1024 byte floor)
			return new Response(new Uint8Array(256), { status: 200 });
		}) as typeof fetch;
		try {
			const cache = new InstantVoiceCache();
			cache.warm({
				workspace: "ws1" as import("@earendil-works/pi-roam/v1").WorkspaceId,
				robot: "r1" as import("../contract.ts").RobotId,
				ageBand: "young",
				voice: { engine: "supertonic", voice: "v1", speed: 1 },
				language: "en",
			});
			const fakeCtx = {
				decodeAudioData: () => decodeGate.promise,
			} as unknown as AudioContext;
			const pendingPick = cache.pick("surprise", fakeCtx);
			// Switch voice mid-decode: old decodeAudioData result must be rejected by generation guard!
			cache.warm({
				workspace: "ws1" as import("@earendil-works/pi-roam/v1").WorkspaceId,
				robot: "r1" as import("../contract.ts").RobotId,
				ageBand: "young",
				voice: { engine: "supertonic", voice: "v2", speed: 1 },
				language: "en",
			});
			decodeGate.resolve({ duration: 0.5 } as AudioBuffer);
			const result = await pendingPick;
			assert.equal(result, undefined, "stale voice decode must not be returned or cached after voice switch");
			cache.dispose();
		} finally {
			globalThis.fetch = prevFetch;
		}
	});

	it("truncates UTF-8 WS close reasons to <= 123 bytes safely and enforces socket-level SSRF lookup", async () => {
		const longEmojiReason = "🚀".repeat(50); // 200 UTF-8 bytes
		const truncated = truncateCloseReason(longEmojiReason);
		assert.ok(Buffer.byteLength(truncated, "utf8") <= 123);
		assert.ok(!truncated.includes("\uFFFD"), "must not split multi-byte UTF-8 code points");

		const disp = createSafeWsDispatcher(((_h: string, _o: unknown, cb: (err: Error) => void) => {
			cb(Object.assign(new Error("Blocked outbound IP address"), { code: "ERR_SSRF_BLOCKED" }));
		}) as never);
		const gotError = deferred<Error>();
		disp.dispatch(
			{ path: "/room", origin: "http://rebind.example", method: "GET" },
			{
				onResponseError(_ctrl, err) {
					gotError.resolve(err);
				},
			},
		);
		const err = await gotError.promise;
		assert.equal((err as { code?: string }).code, "ERR_SSRF_BLOCKED");
	});

	it("re-arms suspended watchdog on resume, keeps running audio alive, and retains/cleans #refTap (VP-02 & VP-04)", () => {
		type FakeTap = {
			onaudioprocess:
				| ((ev: { inputBuffer: { getChannelData: (c: number) => Float32Array; sampleRate: number } }) => void)
				| null;
			disconnected: boolean;
		};
		const tapNodes: FakeTap[] = [];
		const stoppedSources: number[] = [];
		class SuspendedAwareAudioContext {
			state: AudioContextState = "suspended";
			onstatechange: (() => void) | null = null;
			currentTime = 0;
			destination = { connect() {}, disconnect() {} };
			async resume() {}
			async close() {
				this.state = "closed";
			}
			createGain() {
				return {
					gain: { value: 1, cancelScheduledValues() {}, setValueAtTime() {}, linearRampToValueAtTime() {} },
					connect() {},
					disconnect() {},
				};
			}
			createBiquadFilter() {
				return { type: "highpass", frequency: { value: 0 }, connect() {}, disconnect() {} };
			}
			createDynamicsCompressor() {
				return {
					threshold: { value: 0 },
					knee: { value: 0 },
					ratio: { value: 0 },
					attack: { value: 0 },
					release: { value: 0 },
					connect() {},
					disconnect() {},
				};
			}
			createScriptProcessor() {
				const tap = {
					onaudioprocess: null as
						| ((ev: { inputBuffer: { getChannelData: (c: number) => Float32Array; sampleRate: number } }) => void)
						| null,
					disconnected: false,
					connect() {},
					disconnect() {
						tap.disconnected = true;
					},
				};
				tapNodes.push(tap);
				return tap;
			}
			createBufferSource() {
				return {
					buffer: null as unknown,
					onended: null as (() => void) | null,
					connect() {},
					disconnect() {},
					start() {},
					stop() {
						stoppedSources.push(1);
					},
				};
			}
		}

		const prevAudioCtx = (globalThis as { AudioContext?: unknown }).AudioContext;
		const scheduled: Array<{ fn: () => void; ms: number; cleared: boolean }> = [];
		const origSetTimeout = globalThis.setTimeout;
		const origClearTimeout = globalThis.clearTimeout;
		(globalThis as { setTimeout: unknown }).setTimeout = (fn: () => void, ms = 0) => {
			const entry = { fn, ms, cleared: false };
			scheduled.push(entry);
			return entry as unknown as ReturnType<typeof setTimeout>;
		};
		(globalThis as { clearTimeout: unknown }).clearTimeout = (id?: ReturnType<typeof setTimeout>) => {
			const entry = id as unknown as { cleared?: boolean } | undefined;
			if (entry) entry.cleared = true;
		};
		(globalThis as { AudioContext: unknown }).AudioContext = SuspendedAwareAudioContext;
		try {
			const stalled: AudioContext[] = [];
			const playbackAudio: Array<{ samples: Float32Array; rate: number }> = [];
			const pb = new SpeechPlayback({
				log: () => {},
				setMicInputBlockedUntil: () => {},
				onSpeakingChange: () => {},
				onPlaybackAudio: (samples, rate) => playbackAudio.push({ samples, rate }),
				onStalled: (ctx) => stalled.push(ctx),
				onContextState: () => {},
			});

			// VP-02 Case 1: ctx resumes and fires onstatechange -> re-arms full duration + margin instead of 1500 ms
			pb.startPcmStream(24000);
			const ctx = pb.existingContext as unknown as SuspendedAwareAudioContext;
			pb.pushAudioBuffer({ sampleRate: 24000, length: 72000, duration: 3.0 } as AudioBuffer);
			const watchdogs1 = () => scheduled.filter((s) => s.ms >= 1500);
			assert.equal(watchdogs1().length, 1);
			assert.equal(watchdogs1()[0]!.ms, 1500);
			ctx.state = "running";
			ctx.onstatechange?.();
			assert.equal(watchdogs1()[0]!.cleared, true, "onstatechange must cancel suspended 1500 ms timer");
			assert.equal(watchdogs1().length, 2);
			assert.ok(watchdogs1()[1]!.ms >= 5000, `expected >= 5000 ms watchdog, got ${watchdogs1()[1]!.ms}`);
			assert.equal(pb.speaking, true);
			assert.equal(stalled.length, 0);

			// VP-04: #refTap forwards playback samples while active and is cleared/disconnected on close()
			assert.equal(tapNodes.length, 1);
			assert.equal(typeof tapNodes[0]!.onaudioprocess, "function");
			tapNodes[0]!.onaudioprocess?.({
				inputBuffer: { getChannelData: () => new Float32Array([0.5, -0.5]), sampleRate: 24000 },
			});
			assert.equal(playbackAudio.length, 1);
			assert.equal(playbackAudio[0]!.rate, 24000);
			pb.cancelSpeechForBargeIn();

			// VP-02 Case 2: ctx transitions to "running" WITHOUT onstatechange -> 1500 ms callback re-arms instead
			ctx.state = "suspended";
			scheduled.length = 0;
			pb.startPcmStream(24000);
			pb.pushAudioBuffer({ sampleRate: 24000, length: 72000, duration: 3.0 } as AudioBuffer);
			assert.equal(watchdogs1()[0]!.ms, 1500);
			ctx.state = "running";
			watchdogs1()[0]!.fn();
			assert.equal(pb.speaking, true, "must NOT tear down running utterance at 1500 ms");
			assert.equal(stalled.length, 0);
			assert.equal(watchdogs1().length, 2);
			assert.ok(watchdogs1()[1]!.ms >= 5000);
			pb.cancelSpeechForBargeIn();

			// VP-02 Case 3: ctx remains suspended -> 1500 ms watchdog DOES trigger teardown and onStalled
			ctx.state = "suspended";
			scheduled.length = 0;
			pb.startPcmStream(24000);
			pb.pushAudioBuffer({ sampleRate: 24000, length: 72000, duration: 3.0 } as AudioBuffer);
			watchdogs1()[0]!.fn();
			assert.equal(pb.speaking, false);
			assert.equal(stalled.length, 1);
			assert.ok(stoppedSources.length >= 1);

			pb.close();
			assert.equal(tapNodes[0]!.onaudioprocess, null, "close() must clear tap.onaudioprocess");
			assert.equal(tapNodes[0]!.disconnected, true, "close() must disconnect #refTap");
		} finally {
			(globalThis as { AudioContext?: unknown }).AudioContext = prevAudioCtx;
			globalThis.setTimeout = origSetTimeout;
			globalThis.clearTimeout = origClearTimeout;
		}
	});

	it("keeps InstantVoiceCache warm alive across mid-warm dropDecoded() and clears #warmingSignature (VP-03)", async () => {
		const prevFetch = globalThis.fetch;
		let mode: "gated" | "503" | "200" = "gated";
		const fetchGate = deferred<void>();
		let fetchCalls = 0;
		const inflightFetches = new Set<Promise<Response>>();
		globalThis.fetch = (() => {
			fetchCalls += 1;
			const p = (async () => {
				if (mode === "gated") {
					await fetchGate.promise;
					return new Response(new Uint8Array(256), { status: 200 });
				}
				if (mode === "503") return new Response(null, { status: 503 });
				return new Response(new Uint8Array(256), { status: 200 });
			})();
			inflightFetches.add(p);
			void p.finally(() => inflightFetches.delete(p));
			return p;
		}) as typeof fetch;
		try {
			const cache = new InstantVoiceCache();
			const target = {
				workspace: "ws-vp03" as WorkspaceId,
				robot: "r-vp03" as import("../contract.ts").RobotId,
				ageBand: "young" as const,
				voice: { engine: "supertonic", voice: "v1", speed: 1 },
				language: "en",
			};
			const fakeCtx = {
				decodeAudioData: async () => ({ duration: 0.4 }) as AudioBuffer,
			} as unknown as AudioContext;

			// 1. Mid-warm dropDecoded() must NOT abort warm() or lock out #warmingSignature
			cache.warm(target);
			cache.dropDecoded();
			fetchGate.resolve();
			const picked = await cache.pick("surprise", fakeCtx);
			assert.ok(picked !== undefined, "warm() must survive mid-warm dropDecoded() and populate clips");

			// Mid-decode dropDecoded() rejects stale decode while keeping raw clips usable for the next pick()
			const decodeGate = deferred<AudioBuffer>();
			const gatedCtx = {
				decodeAudioData: () => decodeGate.promise,
			} as unknown as AudioContext;
			const staleDecode = cache.pick("ack", gatedCtx);
			cache.dropDecoded();
			decodeGate.resolve({ duration: 0.4 } as AudioBuffer);
			assert.equal(await staleDecode, undefined, "dropDecoded() must still reject in-flight decodeAudioData()");
			assert.ok((await cache.pick("surprise", fakeCtx)) !== undefined, "raw clips must survive dropDecoded()");

			// 2. Wait for all failed 503 fetches to drain, then verify #warmingSignature cleared in finally so retry runs
			cache.dispose();
			mode = "503";
			cache.warm(target);
			while (inflightFetches.size > 0) {
				await Promise.allSettled([...inflightFetches]);
				await new Promise((r) => setTimeout(r, 0));
			}
			const callsAfterFail = fetchCalls;
			mode = "200";
			cache.warm(target);
			const retried = await cache.pick("surprise", fakeCtx);
			assert.ok(fetchCalls > callsAfterFail, "failed warm must clear #warmingSignature in finally so retry runs");
			assert.ok(retried !== undefined);
			cache.dispose();
		} finally {
			globalThis.fetch = prevFetch;
		}
	});

	it("aborts/closes upstream WebSocket when client disconnects before or during withToken (VP-01)", async () => {
		class FakeBridgeSocket extends EventEmitter {
			readonly OPEN = 1;
			readyState = 1;
			closedCalls: Array<{ code?: number; reason?: string }> = [];
			send() {}
			close(code?: number, reason?: string) {
				this.readyState = 3;
				this.closedCalls.push({ code, reason });
				this.emit("close");
			}
		}

		let wsCreated = 0;
		const createdUpstream: Array<{ closeCalls: number; readyState: number }> = [];
		let onConstruct: (() => void) | undefined;
		class FakeUpstreamWs {
			static readonly CONNECTING = 0;
			static readonly OPEN = 1;
			static readonly CLOSING = 2;
			static readonly CLOSED = 3;
			readyState = 0;
			binaryType = "arraybuffer";
			bufferedAmount = 0;
			closeCalls = 0;
			constructor() {
				wsCreated += 1;
				createdUpstream.push(this);
				onConstruct?.();
			}
			addEventListener() {}
			send() {}
			close() {
				this.closeCalls += 1;
				this.readyState = 3;
			}
		}

		const prevWs = globalThis.WebSocket;
		(globalThis as { WebSocket: unknown }).WebSocket = FakeUpstreamWs;
		try {
			const makeCtx = (person: string) =>
				({
					principal: { kind: "person", person },
				}) as unknown as Ctx;
			const makeReq = (robot: string) =>
				({
					params: { workspace: "ws-vp01", robot },
				}) as unknown as HttpRequest;
			const baseDeps = {
				authorize: async () => ({ ref: {} as never, canParticipate: true }),
				speechAt: async () => ({ speech: "sp1", url: "https://speech.example", token: "tok" }),
				resolveSafeOutboundUrl: async (url: string) => url,
				personName: async () => "Kid",
				abortWhenLost: () => {},
			};

			// Case 1: Client disconnects while withToken is awaiting secret lookup -> must throw BEFORE new WebSocket(...)
			const lookupEntered = deferred<void>();
			const secretGate = deferred<void>();
			const sock1 = new FakeBridgeSocket();
			const bridge1 = bridge(sock1, makeReq("r-vp01-a"), makeCtx("p-vp01-a"), {
				...baseDeps,
				withToken: async (_speech, _ctx, use) => {
					lookupEntered.resolve();
					await secretGate.promise;
					return use("secret-token");
				},
			});
			await lookupEntered.promise;
			sock1.close(1000, "bye");
			secretGate.resolve();
			await bridge1;
			assert.equal(wsCreated, 0, "must abort before constructing WebSocket when client already closed");

			// Verify quota was cleanly released (4 subsequent early-closed connections all enter withToken, never 1013)
			for (let i = 0; i < 4; i++) {
				let tokenEntered = false;
				const s = new FakeBridgeSocket();
				await bridge(s, makeReq("r-vp01-a"), makeCtx("p-vp01-a"), {
					...baseDeps,
					withToken: async (_speech, _ctx, use) => {
						tokenEntered = true;
						s.close(1000, "loop");
						return use("secret-token");
					},
				});
				assert.equal(tokenEntered, true, `iteration ${i} must not leak quota slot`);
			}
			assert.equal(wsCreated, 0);

			// Case 2: Client closes inside new WebSocket(...) BEFORE attachUpstream -> post-await MUST close liveUpstream!
			const sock2 = new FakeBridgeSocket();
			onConstruct = () => {
				onConstruct = undefined;
				sock2.close(1000, "race");
			};
			await bridge(sock2, makeReq("r-vp01-b"), makeCtx("p-vp01-b"), {
				...baseDeps,
				withToken: async (_speech, _ctx, use) => use("secret-token"),
			});
			assert.equal(wsCreated, 1);
			assert.ok(
				createdUpstream[0]!.closeCalls >= 1,
				"post-await must explicitly close liveUpstream even when closed === true",
			);

			// Case 3: Client disconnects during async withToken cleanup after use() -> liveUpstream is closed cleanly
			const sock3 = new FakeBridgeSocket();
			const cleanupGate = deferred<void>();
			const bridge3 = bridge(sock3, makeReq("r-vp01-c"), makeCtx("p-vp01-c"), {
				...baseDeps,
				withToken: async (_speech, _ctx, use) => {
					const ws = await use("secret-token");
					sock3.close(1000, "cleanup-race");
					await cleanupGate.promise;
					return ws;
				},
			});
			cleanupGate.resolve();
			await bridge3;
			assert.equal(wsCreated, 2);
			assert.ok(createdUpstream[1]!.closeCalls >= 1);
		} finally {
			(globalThis as { WebSocket: unknown }).WebSocket = prevWs;
		}
	});

	it("watches 'show' for participant role and 'voiceUrl' for viewer role in voice bridge (M2)", async () => {
		class FakeBridgeSocket extends EventEmitter {
			readonly OPEN = 1;
			readyState = 1;
			closedCalls: Array<{ code?: number; reason?: string }> = [];
			send() {}
			close(code?: number, reason?: string) {
				this.readyState = 3;
				this.closedCalls.push({ code, reason });
				this.emit("close");
			}
		}

		class OpenUpstreamWs {
			static readonly CONNECTING = 0;
			static readonly OPEN = 1;
			static readonly CLOSING = 2;
			static readonly CLOSED = 3;
			readyState = 1;
			binaryType = "arraybuffer";
			bufferedAmount = 0;
			closeCalls = 0;
			addEventListener() {}
			send() {}
			close() {
				this.closeCalls += 1;
				this.readyState = 3;
			}
		}

		const prevWs = globalThis.WebSocket;
		(globalThis as { WebSocket: unknown }).WebSocket = OpenUpstreamWs;
		try {
			const makeCtx = (person: string) => ({ principal: { kind: "person", person } }) as unknown as Ctx;
			const makeReq = (robot: string) => ({ params: { workspace: "ws-m2", robot } }) as unknown as HttpRequest;
			const watched: Array<{ prop: string; ctrl: AbortController }> = [];
			const sharedDeps = {
				speechAt: async () => ({ speech: "sp-m2", url: "https://speech.example", token: "tok" }),
				withToken: async <T>(_speech: unknown, _ctx: Ctx, use: (t: string) => Promise<T>) => use("tok"),
				resolveSafeOutboundUrl: async (url: string) => url,
				personName: async () => "Player",
				abortWhenLost: (_ref: unknown, prop: PropertyKey, ctrl: AbortController) => {
					watched.push({ prop: String(prop), ctrl });
				},
			};

			const ownerSock = new FakeBridgeSocket();
			await bridge(ownerSock, makeReq("r-m2-owner"), makeCtx("p-m2-owner"), {
				...sharedDeps,
				authorize: async () => ({ ref: {} as never, canParticipate: true }),
			});
			assert.equal(watched.length, 1);
			assert.equal(watched[0]!.prop, "show");
			watched[0]!.ctrl.abort();
			assert.equal(ownerSock.closedCalls[0]?.code, 1008);

			const viewerSock = new FakeBridgeSocket();
			await bridge(viewerSock, makeReq("r-m2-viewer"), makeCtx("p-m2-viewer"), {
				...sharedDeps,
				authorize: async () => ({ ref: {} as never, canParticipate: false }),
			});
			assert.equal(watched.length, 2);
			assert.equal(watched[1]!.prop, "voiceUrl");
			viewerSock.close(1000, "done");
		} finally {
			(globalThis as { WebSocket: unknown }).WebSocket = prevWs;
		}
	});

	it("keeps active stream open across keepStreamOpen() when prior buffer ends before new audio arrives", async () => {
		const scheduledSources: Array<{ onended: (() => void) | null; started: boolean }> = [];
		class MockAudioContext {
			state: AudioContextState = "running";
			onstatechange: (() => void) | null = null;
			currentTime = 1.0;
			destination = { connect() {}, disconnect() {} };
			async resume() {}
			async close() {
				this.state = "closed";
			}
			createGain() {
				return {
					gain: { value: 1, cancelScheduledValues() {}, setValueAtTime() {}, linearRampToValueAtTime() {} },
					connect() {},
					disconnect() {},
				};
			}
			createBiquadFilter() {
				return { type: "highpass", frequency: { value: 0 }, connect() {}, disconnect() {} };
			}
			createDynamicsCompressor() {
				return {
					threshold: { value: 0 },
					knee: { value: 0 },
					ratio: { value: 0 },
					attack: { value: 0 },
					release: { value: 0 },
					connect() {},
					disconnect() {},
				};
			}
			createScriptProcessor() {
				return { onaudioprocess: null, connect() {}, disconnect() {} };
			}
			createBuffer(_ch: number, frames: number, rate: number) {
				const data = new Float32Array(frames);
				return { sampleRate: rate, length: frames, duration: frames / rate, getChannelData: () => data };
			}
			createBufferSource() {
				const src = {
					buffer: null as unknown,
					onended: null as (() => void) | null,
					started: false,
					connect() {},
					disconnect() {},
					start() {
						src.started = true;
					},
					stop() {},
				};
				scheduledSources.push(src);
				return src;
			}
		}

		class MockWebSocket {
			static readonly CONNECTING = 0;
			static readonly OPEN = 1;
			static readonly CLOSING = 2;
			static readonly CLOSED = 3;
			readonly OPEN = 1;
			readyState = 1;
			binaryType = "arraybuffer";
			onopen: (() => void) | null = null;
			onmessage: ((ev: { data: string | ArrayBuffer }) => void) | null = null;
			onerror: (() => void) | null = null;
			onclose: ((ev: { code: number; reason: string }) => void) | null = null;
			constructor(_url: string) {
				queueMicrotask(() => {
					lastWs = this;
					wsWaiter?.(this);
				});
			}
			send() {}
			close() {
				this.readyState = 3;
			}
			emit(msg: unknown) {
				this.onmessage?.({ data: JSON.stringify(msg) });
			}
			emitBinary(frame: Uint8Array) {
				this.onmessage?.({ data: frame.slice().buffer });
			}
		}

		let lastWs: MockWebSocket | undefined;
		let wsWaiter: ((ws: MockWebSocket) => void) | undefined;
		const waitWs = () =>
			lastWs
				? Promise.resolve(lastWs)
				: new Promise<MockWebSocket>((resolve) => {
						wsWaiter = resolve;
					});

		const prevAudioCtx = (globalThis as { AudioContext?: unknown }).AudioContext;
		const prevWs = globalThis.WebSocket;
		const prevLoc = (globalThis as { location?: unknown }).location;
		(globalThis as { AudioContext: unknown }).AudioContext = MockAudioContext;
		(globalThis as { WebSocket: unknown }).WebSocket = MockWebSocket;
		(globalThis as { location: unknown }).location = { origin: "https://example.test" };
		try {
			// Part 1: Direct SpeechPlayback keepStreamOpen() resolves pending finish and keeps stream alive
			const speakingEvents: boolean[] = [];
			const pb = new SpeechPlayback({
				log: () => {},
				setMicInputBlockedUntil: () => {},
				onSpeakingChange: (s) => speakingEvents.push(s),
				onPlaybackAudio: () => {},
				onStalled: () => {},
				onContextState: () => {},
			});
			const fillerBuf = { sampleRate: 24000, length: 2400, duration: 0.1 } as AudioBuffer;
			pb.playInstantFiller(fillerBuf);
			assert.equal(pb.speaking, true);
			assert.equal(scheduledSources.length, 1);

			const finishP = pb.finishPcmStream();
			pb.keepStreamOpen();
			await finishP;
			scheduledSources[0]!.onended?.();
			assert.equal(pb.speaking, true, "stream must stay open after keepStreamOpen() when prior source ends");
			assert.deepEqual(speakingEvents, [true]);

			pb.pushAudioBuffer({ sampleRate: 24000, length: 2400, duration: 0.1 } as AudioBuffer);
			assert.equal(scheduledSources.length, 2);
			assert.equal(scheduledSources[1]!.started, true);
			const finish2 = pb.finishPcmStream();
			scheduledSources[1]!.onended?.();
			await finish2;
			assert.equal(pb.speaking, false);
			pb.close();

			// Part 2: VoiceEngine #onTtsStart calls keepStreamOpen() so sentence 1 ending does not drop sentence 2 audio
			scheduledSources.length = 0;
			lastWs = undefined;
			const engine = new VoiceEngine(
				{ address: async () => "/x/arcade.gamelab/voice/room/ws/r-keep" },
				() => undefined,
				() => ({ engine: "supertonic", voice: "supertonic-F2", speed: 1, language: "en" }),
				() => {},
				() => true,
			);
			engine.startSpeakerOnly();
			const ws = await waitWs();
			ws.emit({
				type: "welcome",
				room: "p2-arcade-r-keep",
				you: { id: "p1", name: "Kid", role: "owner", connections: 1, connectionId: "c1" },
				members: [{ id: "p1", name: "Kid", role: "owner", connections: 1 }],
				tts: { engine: "supertonic", voice: "supertonic-F1", speed: null, language: "en" },
				current: null,
				micSampleRate: 16000,
			});

			const makeAudioFrame = (id: string) => {
				const idBytes = [...Buffer.from(id, "ascii")];
				const headerLen = 2 + idBytes.length;
				const pad = headerLen & 1 ? [0] : [];
				return new Uint8Array([AGENT_AUDIO, idBytes.length, ...idBytes, ...pad, ...new Uint8Array(960)]);
			};

			ws.emit({ type: "tts_start", id: "s0-0", engine: "supertonic", voice: "v1", sampleRate: 24000 });
			ws.emitBinary(makeAudioFrame("s0-0"));
			assert.equal(scheduledSources.length, 1);
			assert.equal(engine.phase, "speaking");

			// Sentence 1 finishes on server while its buffer is still playing -> arms finishPcmStream()
			ws.emit({ type: "tts_done", id: "s0-0", cancelled: false });
			// Sentence 2 starts before sentence 1 buffer drains -> must call keepStreamOpen()
			ws.emit({ type: "tts_start", id: "s0-1", engine: "supertonic", voice: "v1", sampleRate: 24000 });
			// Sentence 1 buffer ends BEFORE sentence 2 first audio chunk arrives
			scheduledSources[0]!.onended?.();
			assert.equal(engine.phase, "speaking", "stream must remain active between tts_start and first audio chunk");

			ws.emitBinary(makeAudioFrame("s0-1"));
			assert.equal(scheduledSources.length, 2, "new sentence audio must be scheduled instead of dropped");
			assert.equal(scheduledSources[1]!.started, true);

			ws.emit({ type: "tts_done", id: "s0-1", cancelled: false });
			scheduledSources[1]!.onended?.();
			assert.equal(engine.phase, "listening");
			engine.stop();
		} finally {
			(globalThis as { AudioContext?: unknown }).AudioContext = prevAudioCtx;
			(globalThis as { WebSocket: unknown }).WebSocket = prevWs;
			(globalThis as { location: unknown }).location = prevLoc;
		}
	});

	it("cancels playSurpriseReaction() cleanly when stop() fires during resume() or the 220 ms filler timer", async () => {
		let ctxCreations = 0;
		let oscillatorCalls = 0;
		let resumeGate = deferred<void>();
		class GatedAudioContext {
			state: AudioContextState = "suspended";
			onstatechange: (() => void) | null = null;
			currentTime = 0;
			destination = { connect() {}, disconnect() {} };
			constructor() {
				ctxCreations += 1;
			}
			async resume() {
				await resumeGate.promise;
				this.state = "running";
			}
			async close() {
				this.state = "closed";
			}
			createOscillator() {
				oscillatorCalls += 1;
				return {
					type: "sine",
					frequency: { setValueAtTime() {} },
					onended: null,
					connect() {},
					disconnect() {},
					start() {},
					stop() {},
				};
			}
			createGain() {
				return {
					gain: {
						value: 1,
						cancelScheduledValues() {},
						setValueAtTime() {},
						linearRampToValueAtTime() {},
						exponentialRampToValueAtTime() {},
					},
					connect() {},
					disconnect() {},
				};
			}
			createBiquadFilter() {
				return { type: "highpass", frequency: { value: 0 }, connect() {}, disconnect() {} };
			}
			createDynamicsCompressor() {
				return {
					threshold: { value: 0 },
					knee: { value: 0 },
					ratio: { value: 0 },
					attack: { value: 0 },
					release: { value: 0 },
					connect() {},
					disconnect() {},
				};
			}
			createScriptProcessor() {
				return { onaudioprocess: null, connect() {}, disconnect() {} };
			}
		}

		class StubWebSocket {
			static readonly CONNECTING = 0;
			static readonly OPEN = 1;
			static readonly CLOSING = 2;
			static readonly CLOSED = 3;
			readonly OPEN = 1;
			readyState = 1;
			binaryType = "arraybuffer";
			send() {}
			close() {
				this.readyState = 3;
			}
		}

		const prevAudioCtx = (globalThis as { AudioContext?: unknown }).AudioContext;
		const prevWs = globalThis.WebSocket;
		const prevLoc = (globalThis as { location?: unknown }).location;
		const origSetTimeout = globalThis.setTimeout;
		const origClearTimeout = globalThis.clearTimeout;
		const timers220: Array<{ fn: () => void; cleared: boolean }> = [];
		(globalThis as { setTimeout: unknown }).setTimeout = (fn: () => void, ms = 0) => {
			if (ms === 220) {
				const entry = { fn, cleared: false };
				timers220.push(entry);
				return entry as unknown as ReturnType<typeof setTimeout>;
			}
			return origSetTimeout(fn, ms);
		};
		(globalThis as { clearTimeout: unknown }).clearTimeout = (id?: ReturnType<typeof setTimeout>) => {
			const entry = id as unknown as { cleared?: boolean } | undefined;
			if (entry && typeof entry === "object" && "cleared" in entry) {
				entry.cleared = true;
				return;
			}
			origClearTimeout(id);
		};
		(globalThis as { AudioContext: unknown }).AudioContext = GatedAudioContext;
		(globalThis as { WebSocket: unknown }).WebSocket = StubWebSocket;
		(globalThis as { location: unknown }).location = { origin: "https://example.test" };
		try {
			let pickCalls = 0;
			const fakeInstant = {
				pick: async () => {
					pickCalls += 1;
					return undefined;
				},
				dropDecoded: () => {},
				warm: () => {},
				dispose: () => {},
			} as unknown as InstantVoiceCache;

			const engine = new VoiceEngine(
				{ address: async () => "/x/arcade.gamelab/voice/room/ws/r-surprise" },
				() => undefined,
				() => ({ engine: "supertonic", voice: "v1", speed: 1, language: "en", instantReactions: true }),
				() => {},
				() => true,
				fakeInstant,
			);

			const drainAsync = () => new Promise<void>((r) => origSetTimeout(r, 0));

			try {
				// Case 1: stop() while ctx.resume() is pending -> neither chime nor 220 ms timer nor AudioContext leak occurs
				engine.playSurpriseReaction();
				assert.equal(ctxCreations, 1);
				engine.stop();
				resumeGate.resolve();
				await drainAsync();
				assert.equal(oscillatorCalls, 0, "chime must not play after stop()");
				assert.equal(timers220.length, 0, "220 ms timer must not be scheduled after stop()");
				assert.equal(pickCalls, 0);
				assert.equal(ctxCreations, 1);

				// Case 2: stop() followed immediately by startSpeakerOnly() before stale ctx.resume() resolves
				resumeGate = deferred<void>();
				engine.playSurpriseReaction();
				assert.equal(ctxCreations, 2);
				engine.stop();
				engine.startSpeakerOnly();
				resumeGate.resolve();
				await drainAsync();
				assert.equal(oscillatorCalls, 0, "stale ctx.resume() must be rejected by #fillerSeq across restart");
				assert.equal(timers220.length, 0);
				engine.stop();

				// Case 3: stop() while 220 ms timer is pending -> timer is cleared AND stale callback is a no-op
				resumeGate = deferred<void>();
				resumeGate.resolve();
				engine.playSurpriseReaction();
				await drainAsync();
				assert.equal(timers220.length, 1);
				engine.stop();
				assert.equal(timers220[0]!.cleared, true, "stop() must clear #fillerTimer");
				const ctxCountAtStop = ctxCreations;
				timers220[0]!.fn();
				await drainAsync();
				assert.equal(pickCalls, 0, "stale 220 ms callback must not call #playInstantClip after stop()");
				assert.equal(ctxCreations, ctxCountAtStop, "must not recreate AudioContext after stop()");
			} finally {
				engine.stop();
			}
		} finally {
			(globalThis as { AudioContext?: unknown }).AudioContext = prevAudioCtx;
			(globalThis as { WebSocket: unknown }).WebSocket = prevWs;
			(globalThis as { location: unknown }).location = prevLoc;
			globalThis.setTimeout = origSetTimeout;
			globalThis.clearTimeout = origClearTimeout;
		}
	});

	it("never lets connecting WS mask active speaking/working phases or wipe saying, and preserves permanent-close error on denied mic upgrade", async () => {
		const createdSockets: Array<{
			readyState: number;
			emitClose: (code: number, reason?: string) => void;
		}> = [];
		class ConnectingAudioContext {
			state: AudioContextState = "running";
			onstatechange: (() => void) | null = null;
			currentTime = 0;
			destination = { connect() {}, disconnect() {} };
			async resume() {
				this.state = "running";
			}
			async close() {
				this.state = "closed";
			}
			createBufferSource() {
				return {
					buffer: null as unknown,
					onended: null as (() => void) | null,
					connect() {},
					disconnect() {},
					start() {},
					stop() {},
				};
			}
			createOscillator() {
				return {
					type: "sine",
					frequency: { setValueAtTime() {} },
					onended: null,
					connect() {},
					disconnect() {},
					start() {},
					stop() {},
				};
			}
			createGain() {
				return {
					gain: {
						value: 1,
						cancelScheduledValues() {},
						setValueAtTime() {},
						linearRampToValueAtTime() {},
						exponentialRampToValueAtTime() {},
					},
					connect() {},
					disconnect() {},
				};
			}
			createBiquadFilter() {
				return { type: "highpass", frequency: { value: 0 }, connect() {}, disconnect() {} };
			}
			createDynamicsCompressor() {
				return {
					threshold: { value: 0 },
					knee: { value: 0 },
					ratio: { value: 0 },
					attack: { value: 0 },
					release: { value: 0 },
					connect() {},
					disconnect() {},
				};
			}
			createScriptProcessor() {
				return { onaudioprocess: null, connect() {}, disconnect() {} };
			}
		}

		class ConnectingWebSocket {
			static readonly CONNECTING = 0;
			static readonly OPEN = 1;
			static readonly CLOSING = 2;
			static readonly CLOSED = 3;
			readonly OPEN = 1;
			readyState = 0;
			binaryType = "arraybuffer";
			onclose: ((ev: { code: number; reason: string }) => void) | null = null;
			onopen: (() => void) | null = null;
			onmessage: ((ev: { data: unknown }) => void) | null = null;
			onerror: (() => void) | null = null;
			constructor() {
				createdSockets.push({
					readyState: this.readyState,
					emitClose: (code, reason = "") => {
						this.readyState = 3;
						this.onclose?.({ code, reason });
					},
				});
			}
			send() {}
			close() {
				this.readyState = 3;
			}
		}

		const prevAudioCtx = (globalThis as { AudioContext?: unknown }).AudioContext;
		const prevWs = globalThis.WebSocket;
		const prevLoc = (globalThis as { location?: unknown }).location;
		const prevNavDesc = Object.getOwnPropertyDescriptor(globalThis, "navigator");
		(globalThis as { AudioContext: unknown }).AudioContext = ConnectingAudioContext;
		(globalThis as { WebSocket: unknown }).WebSocket = ConnectingWebSocket;
		(globalThis as { location: unknown }).location = { origin: "https://example.test" };
		Object.defineProperty(globalThis, "navigator", {
			configurable: true,
			value: {
				mediaDevices: {
					getUserMedia: async () => {
						throw new DOMException("Permission denied", "NotAllowedError");
					},
					addEventListener() {},
					removeEventListener() {},
				},
			},
		});
		try {
			let viewValue: ConversationView = { docs: {}, entries: [] } as unknown as ConversationView;
			let emitView: ((msg: { kind: "value"; value: ConversationView }) => Promise<void> | void) | undefined;
			const fakeChat = {
				view: {
					get value() {
						return viewValue;
					},
					watch: async () => ({
						value: viewValue,
						start(cb: (msg: { kind: "value"; value: ConversationView }) => Promise<void> | void) {
							emitView = cb;
						},
						stop: async () => {},
					}),
				},
				run: async <T>(fn: (ctx: Ctx) => Promise<T>) => ({
					kind: "ok" as const,
					value: await fn(BACKGROUND_CONTEXT as unknown as Ctx),
				}),
				send: async () => {},
				stop: async () => ({ restored: [] }),
			};
			const fakeInstant = {
				pick: async () => ({
					phrase: { text: "Building your game!" },
					buffer: { duration: 1 } as unknown as AudioBuffer,
				}),
				dropDecoded: () => {},
				warm: () => {},
				dispose: () => {},
			} as unknown as InstantVoiceCache;

			const engine = new VoiceEngine(
				{ address: async () => "/x/arcade.gamelab/voice/room/ws/r-phase" },
				() => fakeChat as unknown as ReturnType<ConstructorParameters<typeof VoiceEngine>[1]>,
				() => ({ engine: "supertonic", voice: "v1", speed: 1, language: "en", instantReactions: true }),
				() => {},
				() => true,
				fakeInstant,
			);
			const drainAsync = () => new Promise<void>((r) => setTimeout(r, 10));

			try {
				// MEDIUM #1a: Local instant reaction plays while WS is still CONNECTING -> phase must be "speaking" & saying preserved!
				engine.playTypedReaction("Make a dinosaur jumper");
				await drainAsync();
				assert.equal(engine.phase, "speaking", "connecting WS must not mask active local reaction playback");
				assert.equal(engine.saying, "Building your game!", "connecting WS must not wipe engine.saying");

				// Stop local playback and simulate Chord busy/working while WS is still CONNECTING
				engine.interrupt();
				viewValue = {
					docs: { "pi.live": { run: { kind: "busy" }, tools: [{ name: "saveGame" }] } },
					entries: [],
				} as unknown as ConversationView;
				await emitView?.({ kind: "value", value: viewValue });
				assert.equal(engine.phase, "working", "connecting WS must not mask active working state");

				viewValue = {
					docs: { "pi.live": { run: { kind: "busy" }, tools: [] } },
					entries: [],
				} as unknown as ConversationView;
				await emitView?.({ kind: "value", value: viewValue });
				assert.equal(engine.phase, "thinking", "connecting WS must not mask active thinking state");

				// When idle with WS still CONNECTING, phase returns cleanly to "connecting"
				viewValue = { docs: {}, entries: [] } as unknown as ConversationView;
				await emitView?.({ kind: "value", value: viewValue });
				assert.equal(engine.phase, "connecting");

				// LOW #1: Permanent close (4403) followed by mic-denied upgrade must keep phase === "error" (not shift to "connecting")
				assert.ok(createdSockets.length >= 1);
				createdSockets.at(-1)!.emitClose(4403, "Forbidden");
				assert.equal(engine.phase, "error");
				const socketsBeforeUpgrade = createdSockets.length;
				await engine.start();
				assert.equal(engine.phase, "error", "denied mic upgrade after permanent close must preserve error phase");
				assert.equal(createdSockets.length, socketsBeforeUpgrade, "must not reconnect after permanent close");
			} finally {
				engine.stop();
			}
		} finally {
			(globalThis as { AudioContext?: unknown }).AudioContext = prevAudioCtx;
			(globalThis as { WebSocket: unknown }).WebSocket = prevWs;
			(globalThis as { location: unknown }).location = prevLoc;
			if (prevNavDesc) Object.defineProperty(globalThis, "navigator", prevNavDesc);
		}
	});

	it("returns early from bridge() when client socket is already closing or closed (LOW #2)", async () => {
		class ClosedBridgeSocket extends EventEmitter {
			readonly OPEN = 1;
			readyState = 3;
			send() {}
			close() {}
		}
		let authCalled = false;
		let speechCalled = false;
		await bridge(
			new ClosedBridgeSocket(),
			{ params: { workspace: "ws-closed", robot: "r-closed" } } as unknown as HttpRequest,
			{ principal: { kind: "person", person: "p-closed" } } as unknown as Ctx,
			{
				authorize: async () => {
					authCalled = true;
					return null;
				},
				speechAt: async () => {
					speechCalled = true;
					return undefined;
				},
			},
		);
		assert.equal(authCalled, false, "bridge must exit before authorize when socket is not OPEN");
		assert.equal(speechCalled, false, "bridge must exit before speechAt when socket is not OPEN");
	});

	it("prevents hidden/background tabs from split-brain dual-leader speech and restores permanentlyClosed when playing races getUserMedia", async () => {
		const channelsByName = new Map<string, Set<MockBroadcastChannel>>();
		const postedClaims: Array<{ name: string; data: unknown }> = [];
		class MockBroadcastChannel {
			readonly name: string;
			onmessage: ((ev: { data: unknown }) => void) | null = null;
			constructor(name: string) {
				this.name = name;
				let set = channelsByName.get(name);
				if (!set) {
					set = new Set();
					channelsByName.set(name, set);
				}
				set.add(this);
			}
			postMessage(data: unknown): void {
				postedClaims.push({ name: this.name, data });
				for (const peer of channelsByName.get(this.name) ?? []) {
					if (peer !== this) peer.onmessage?.({ data });
				}
			}
			close(): void {
				channelsByName.get(this.name)?.delete(this);
			}
		}

		class LeaderTestWebSocket {
			static readonly CONNECTING = 0;
			static readonly OPEN = 1;
			static readonly CLOSING = 2;
			static readonly CLOSED = 3;
			readonly OPEN = 1;
			readyState = 1;
			binaryType = "arraybuffer";
			sent: string[] = [];
			onopen: (() => void) | null = null;
			onmessage: ((ev: { data: unknown }) => void) | null = null;
			onclose: ((ev: { code: number; reason: string }) => void) | null = null;
			onerror: (() => void) | null = null;
			constructor() {
				leaderSockets.push(this);
				queueMicrotask(() => {
					if (this.readyState === 1) this.onopen?.();
				});
			}
			send(data: string): void {
				this.sent.push(data);
			}
			close(): void {
				this.readyState = 3;
			}
			emitClose(code: number, reason = ""): void {
				this.readyState = 3;
				this.onclose?.({ code, reason });
			}
		}

		class LeaderAudioContext {
			state: AudioContextState = "running";
			onstatechange: (() => void) | null = null;
			currentTime = 0;
			destination = { connect() {}, disconnect() {} };
			async resume() {
				this.state = "running";
			}
			async close() {
				this.state = "closed";
			}
			createMediaStreamSource() {
				return { connect() {}, disconnect() {} };
			}
			createScriptProcessor() {
				return { onaudioprocess: null, connect() {}, disconnect() {} };
			}
			createGain() {
				return { gain: { value: 1 }, connect() {}, disconnect() {} };
			}
			createBiquadFilter() {
				return { type: "highpass", frequency: { value: 0 }, connect() {}, disconnect() {} };
			}
			createDynamicsCompressor() {
				return {
					threshold: { value: 0 },
					knee: { value: 0 },
					ratio: { value: 0 },
					attack: { value: 0 },
					release: { value: 0 },
					connect() {},
					disconnect() {},
				};
			}
		}

		const leaderSockets: LeaderTestWebSocket[] = [];
		const docListeners = new Set<() => void>();
		let currentVisibility: "visible" | "hidden" = "visible";
		const fakeDoc = {
			get visibilityState() {
				return currentVisibility;
			},
			addEventListener(type: string, fn: () => void) {
				if (type === "visibilitychange") docListeners.add(fn);
			},
			removeEventListener(type: string, fn: () => void) {
				if (type === "visibilitychange") docListeners.delete(fn);
			},
		};
		const winListeners = new Set<() => void>();
		const fakeWin = {
			addEventListener(type: string, fn: () => void) {
				if (type === "focus") winListeners.add(fn);
			},
			removeEventListener(type: string, fn: () => void) {
				if (type === "focus") winListeners.delete(fn);
			},
		};

		let micGate = deferred<MediaStream>();
		const prevBc = (globalThis as { BroadcastChannel?: unknown }).BroadcastChannel;
		const prevDoc = (globalThis as { document?: unknown }).document;
		const prevWin = (globalThis as { window?: unknown }).window;
		const prevWs = globalThis.WebSocket;
		const prevLoc = (globalThis as { location?: unknown }).location;
		const prevAudioCtx = (globalThis as { AudioContext?: unknown }).AudioContext;
		const prevNavDesc = Object.getOwnPropertyDescriptor(globalThis, "navigator");

		(globalThis as { BroadcastChannel: unknown }).BroadcastChannel = MockBroadcastChannel;
		(globalThis as { document: unknown }).document = fakeDoc;
		(globalThis as { window: unknown }).window = fakeWin;
		(globalThis as { WebSocket: unknown }).WebSocket = LeaderTestWebSocket;
		(globalThis as { location: unknown }).location = { origin: "https://example.test" };
		(globalThis as { AudioContext: unknown }).AudioContext = LeaderAudioContext;
		Object.defineProperty(globalThis, "navigator", {
			configurable: true,
			value: {
				mediaDevices: {
					getUserMedia: () => {
						micGate = deferred<MediaStream>();
						return micGate.promise;
					},
					addEventListener() {},
					removeEventListener() {},
				},
			},
		});

		const drainAsync = () => new Promise<void>((r) => setTimeout(r, 15));
		const makeChat = () => {
			let value: ConversationView = { docs: {}, entries: [] } as unknown as ConversationView;
			let emit: ((msg: { kind: "value"; value: ConversationView }) => Promise<void> | void) | undefined;
			let nextId = 0;
			return {
				chat: {
					view: {
						get value() {
							return value;
						},
						watch: async () => ({
							value,
							start(cb: (msg: { kind: "value"; value: ConversationView }) => Promise<void> | void) {
								emit = cb;
							},
							stop: async () => {},
						}),
					},
					run: async <T>(fn: (ctx: Ctx) => Promise<T>) => ({
						kind: "ok" as const,
						value: await fn(BACKGROUND_CONTEXT as unknown as Ctx),
					}),
					send: async () => {},
					stop: async () => ({ restored: [] }),
				},
				emitAnswer: async (text: string) => {
					nextId += 1;
					value = {
						docs: {},
						entries: [
							...value.entries,
							{
								id: nextId,
								model: [{ role: "assistant", timestamp: 1000 + nextId, content: [{ type: "text", text }] }],
							},
						],
					} as unknown as ConversationView;
					await emit?.({ kind: "value", value });
				},
			};
		};

		const chat1 = makeChat();
		const chat2 = makeChat();
		const tab1 = new VoiceEngine(
			{ address: async () => "/x/arcade.gamelab/voice/room/ws/r-tabs?sig=tab1" },
			() => chat1.chat as unknown as ReturnType<ConstructorParameters<typeof VoiceEngine>[1]>,
			() => ({ engine: "supertonic", voice: "v1", speed: 1, language: "en" }),
			() => {},
			() => true,
		);
		const tab2 = new VoiceEngine(
			{ address: async () => "/x/arcade.gamelab/voice/room/ws/r-tabs?sig=tab2" },
			() => chat2.chat as unknown as ReturnType<ConstructorParameters<typeof VoiceEngine>[1]>,
			() => ({ engine: "supertonic", voice: "v1", speed: 1, language: "en" }),
			() => {},
			() => true,
		);
		const coldEngine = new VoiceEngine(
			{ address: async () => "/x/arcade.gamelab/voice/room/ws/r-race" },
			() => undefined,
			() => ({ engine: "supertonic", voice: "v1", speed: 1, language: "en" }),
			() => {},
			() => true,
		);

		try {
			// MEDIUM #1: Tab 1 starts visible -> claims leadership; Tab 2 starts hidden -> must NOT claim or speak!
			currentVisibility = "visible";
			tab1.startSpeakerOnly();
			await drainAsync();
			assert.equal(postedClaims.length, 1, "visible tab 1 must claim leadership");
			assert.equal(leaderSockets.length, 1);
			const ws1 = leaderSockets[0]!;

			currentVisibility = "hidden";
			tab2.startSpeakerOnly();
			await drainAsync();
			assert.equal(postedClaims.length, 1, "hidden tab 2 must NOT post a claim message");
			assert.equal(leaderSockets.length, 2);
			const ws2 = leaderSockets[1]!;

			// Both tabs receive the same robot reply -> ONLY visible Tab 1 sends `speak`, hidden Tab 2 stays silent!
			await chat1.emitAnswer("Hello player!");
			await chat2.emitAnswer("Hello player!");
			await drainAsync();
			assert.ok(
				ws1.sent.some((s) => s.includes('"type":"speak"')),
				"visible leader tab 1 must send speak command",
			);
			assert.equal(
				ws2.sent.some((s) => s.includes('"type":"speak"')),
				false,
				"hidden background tab 2 must NOT send duplicate speak command",
			);

			// Once Tab 2 becomes visible, `#onTabActive` claims leadership and Tab 1 yields cleanly
			currentVisibility = "visible";
			for (const fn of [...docListeners]) fn();
			await drainAsync();
			assert.ok(postedClaims.length >= 2, "becoming visible must broadcast claim");
			ws1.sent.length = 0;
			ws2.sent.length = 0;
			await chat1.emitAnswer("Ready for level two!");
			await chat2.emitAnswer("Ready for level two!");
			await drainAsync();
			assert.equal(
				ws1.sent.some((s) => s.includes('"type":"speak"')),
				false,
				"yielded tab 1 must stop sending speak commands",
			);
			assert.ok(
				ws2.sent.some((s) => s.includes('"type":"speak"')),
				"newly visible tab 2 must take over speaking",
			);

			// LOW #1 (upgrading race): permanent close (4403), then start() races setPlaying(true) during getUserMedia
			ws2.emitClose(4403, "Forbidden");
			assert.equal(tab2.phase, "error");
			const upgradePromise = tab2.start();
			await drainAsync();
			tab2.setPlaying(true);
			let stoppedTracks = 0;
			micGate.resolve({
				getTracks: () => [
					{
						stop() {
							stoppedTracks += 1;
						},
					},
				],
				getAudioTracks: () => [],
			} as unknown as MediaStream);
			await upgradePromise;
			assert.equal(stoppedTracks, 1, "raced mic track must be stopped when playing becomes true");
			assert.equal(tab2.phase, "error", "upgrading race with setPlaying(true) must restore permanentlyClosed/error");

			// LOW #1 (cold-start race): cold start() races setPlaying(true) -> must reset running=false and phase="off"
			const coldPromise = coldEngine.start();
			await drainAsync();
			coldEngine.setPlaying(true);
			micGate.resolve({
				getTracks: () => [
					{
						stop() {
							stoppedTracks += 1;
						},
					},
				],
				getAudioTracks: () => [],
			} as unknown as MediaStream);
			await coldPromise;
			assert.equal(coldEngine.running, false, "cold start raced by setPlaying(true) must not leave running=true");
			assert.equal(coldEngine.phase, "off", "cold start raced by setPlaying(true) must reset phase to off");
		} finally {
			tab1.stop();
			tab2.stop();
			coldEngine.stop();
			(globalThis as { BroadcastChannel?: unknown }).BroadcastChannel = prevBc;
			(globalThis as { document?: unknown }).document = prevDoc;
			(globalThis as { window?: unknown }).window = prevWin;
			(globalThis as { WebSocket: unknown }).WebSocket = prevWs;
			(globalThis as { location?: unknown }).location = prevLoc;
			(globalThis as { AudioContext?: unknown }).AudioContext = prevAudioCtx;
			if (prevNavDesc) Object.defineProperty(globalThis, "navigator", prevNavDesc);
		}
	});

	it("clears heard timer on new quiet/typing reply and on #onTtsStart in voice mode (#89 MEDIUM #1)", async () => {
		const scheduledSources: Array<{ onended: (() => void) | null }> = [];
		class HeardAudioContext {
			state: AudioContextState = "running";
			onstatechange: (() => void) | null = null;
			currentTime = 0;
			destination = { connect() {}, disconnect() {} };
			async resume() {}
			async close() {
				this.state = "closed";
			}
			createGain() {
				return {
					gain: { value: 1, cancelScheduledValues() {}, setValueAtTime() {}, linearRampToValueAtTime() {} },
					connect() {},
					disconnect() {},
				};
			}
			createBiquadFilter() {
				return { type: "highpass", frequency: { value: 0 }, connect() {}, disconnect() {} };
			}
			createDynamicsCompressor() {
				return {
					threshold: { value: 0 },
					knee: { value: 0 },
					ratio: { value: 0 },
					attack: { value: 0 },
					release: { value: 0 },
					connect() {},
					disconnect() {},
				};
			}
			createScriptProcessor() {
				return { onaudioprocess: null, connect() {}, disconnect() {} };
			}
			createBuffer(_ch: number, frames: number, rate: number) {
				const data = new Float32Array(frames);
				return { sampleRate: rate, length: frames, duration: frames / rate, getChannelData: () => data };
			}
			createBufferSource() {
				const src = {
					buffer: null as unknown,
					onended: null as (() => void) | null,
					connect() {},
					disconnect() {},
					start() {},
					stop() {},
				};
				scheduledSources.push(src);
				return src;
			}
		}

		class HeardWebSocket {
			static readonly CONNECTING = 0;
			static readonly OPEN = 1;
			static readonly CLOSING = 2;
			static readonly CLOSED = 3;
			readonly OPEN = 1;
			readyState = 1;
			binaryType = "arraybuffer";
			sent: string[] = [];
			onopen: (() => void) | null = null;
			onmessage: ((ev: { data: unknown }) => void) | null = null;
			onclose: ((ev: { code: number; reason: string }) => void) | null = null;
			onerror: (() => void) | null = null;
			constructor() {
				sockets.push(this);
				queueMicrotask(() => {
					if (this.readyState === 1) this.onopen?.();
				});
			}
			send(data: string): void {
				this.sent.push(data);
			}
			close(): void {
				this.readyState = 3;
			}
			emit(msg: unknown): void {
				this.onmessage?.({ data: JSON.stringify(msg) });
			}
			emitBinary(frame: Uint8Array): void {
				this.onmessage?.({ data: frame.slice().buffer });
			}
		}

		const sockets: HeardWebSocket[] = [];
		const prevWs = globalThis.WebSocket;
		const prevLoc = (globalThis as { location?: unknown }).location;
		const prevAudioCtx = (globalThis as { AudioContext?: unknown }).AudioContext;
		(globalThis as { WebSocket: unknown }).WebSocket = HeardWebSocket;
		(globalThis as { location: unknown }).location = { origin: "https://example.test" };
		(globalThis as { AudioContext: unknown }).AudioContext = HeardAudioContext;

		const drainAsync = () => new Promise<void>((r) => setTimeout(r, 15));
		const makeChat = () => {
			let value: ConversationView = { docs: {}, entries: [] } as unknown as ConversationView;
			let emit: ((msg: { kind: "value"; value: ConversationView }) => Promise<void> | void) | undefined;
			let nextId = 0;
			return {
				chat: {
					view: {
						get value() {
							return value;
						},
						watch: async () => ({
							value,
							start(cb: (msg: { kind: "value"; value: ConversationView }) => Promise<void> | void) {
								emit = cb;
							},
							stop: async () => {},
						}),
					},
					run: async <T>(fn: (ctx: Ctx) => Promise<T>) => ({
						kind: "ok" as const,
						value: await fn(BACKGROUND_CONTEXT as unknown as Ctx),
					}),
					send: async () => {},
					stop: async () => ({ restored: [] }),
				},
				emitBusy: async () => {
					value = { ...value, docs: { "pi.live": { run: { id: "r1" } } } } as unknown as ConversationView;
					await emit?.({ kind: "value", value });
				},
				emitAnswer: async (text: string) => {
					nextId += 1;
					value = {
						docs: {},
						entries: [
							...value.entries,
							{
								id: nextId,
								model: [{ role: "assistant", timestamp: 2000 + nextId, content: [{ type: "text", text }] }],
							},
						],
					} as unknown as ConversationView;
					await emit?.({ kind: "value", value });
				},
			};
		};

		const quietChat = makeChat();
		const quietEngine = new VoiceEngine(
			{ address: async () => "/x/arcade.gamelab/voice/room/ws/r-quiet" },
			() => quietChat.chat as unknown as ReturnType<ConstructorParameters<typeof VoiceEngine>[1]>,
			() => ({ engine: "supertonic", voice: "v1", speed: 1, language: "en" }),
			() => {},
			() => true,
		);

		const voiceChat = makeChat();
		const voiceEngine = new VoiceEngine(
			{ address: async () => "/x/arcade.gamelab/voice/room/ws/r-voice" },
			() => voiceChat.chat as unknown as ReturnType<ConstructorParameters<typeof VoiceEngine>[1]>,
			() => ({ engine: "supertonic", voice: "v1", speed: 1, language: "en" }),
			() => {},
			() => true,
		);

		try {
			// Repro A (Quiet/Typing mode): fast reply immediately clears unexpired 5s `heard` so `lastReplyText` is shown
			quietEngine.setSpeechOutputEnabled(false);
			quietEngine.startTextOnly();
			await drainAsync();
			quietEngine.clearReplyText("Hi");
			assert.equal(quietEngine.heard, "Hi");
			assert.equal(quietEngine.lastReplyText, undefined);

			await quietChat.emitAnswer("Hi! What game shall we build?");
			await drainAsync();
			assert.equal(quietEngine.lastReplyText, "Hi! What game shall we build?");
			assert.equal(quietEngine.heard, undefined, "new reply in quiet/typing mode must clear heard immediately");

			// Repro B (Voice mode, short < 5s TTS reply): `#onTtsStart` clears `heard` so post-TTS never flashes back
			voiceEngine.startSpeakerOnly();
			await drainAsync();
			const ws = sockets.at(-1)!;

			// Deliver first turn reply so conversation has an existing completed answer
			await voiceChat.emitAnswer("Ready to play!");
			await drainAsync();
			assert.equal(voiceEngine.lastReplyText, "Ready to play!");

			// Child speaks "Ready?" -> `#showHeard("Ready?")`; thinking update with only old reply must NOT wipe `heard`
			ws.emit({ type: "final", text: "Ready?" });
			assert.equal(voiceEngine.heard, "Ready?");
			await voiceChat.emitBusy();
			await drainAsync();
			assert.equal(
				voiceEngine.heard,
				"Ready?",
				"stale completed reply must not clear heard while robot is thinking",
			);

			// Assistant sends short reply "Yes!", then TTS starts even if `heard` was re-shown right before tts_start
			ws.sent.length = 0;
			await voiceChat.emitAnswer("Yes!");
			await drainAsync();
			const speakMsg = ws.sent
				.map((s) => JSON.parse(s) as { type?: string; id?: string })
				.find((m) => m.type === "speak");
			assert.ok(speakMsg?.id, "voice engine must send speak command");

			// Explicitly verify `#onTtsStart` itself clears an active `heard` banner
			voiceEngine.clearReplyText("Ready?");
			assert.equal(voiceEngine.heard, "Ready?");
			ws.emit({ type: "tts_start", id: speakMsg.id, engine: "supertonic", voice: "v1", sampleRate: 24000 });
			assert.equal(voiceEngine.heard, undefined, "#onTtsStart must clear active heard immediately");
			assert.equal(voiceEngine.saying, "Yes!");
			assert.equal(voiceEngine.phase, "speaking");

			// Push a valid AGENT_AUDIO PCM frame + finish stream well within 5s -> `saying` clears and `heard` stays undefined (no flash-back)
			const idBytes = [...Buffer.from(speakMsg.id, "ascii")];
			const headerLen = 2 + idBytes.length;
			const pad = headerLen & 1 ? [0] : [];
			const pcmFrame = new Uint8Array([AGENT_AUDIO, idBytes.length, ...idBytes, ...pad, ...new Uint8Array(960)]);
			ws.emitBinary(pcmFrame);
			ws.emit({ type: "tts_done", id: speakMsg.id, cancelled: false });
			await drainAsync();
			assert.ok(scheduledSources.length >= 1, "PCM frame must schedule audio playback");
			for (const src of scheduledSources) src.onended?.();
			await drainAsync();
			assert.equal(voiceEngine.saying, undefined);
			assert.equal(voiceEngine.heard, undefined, "post-TTS end must never flash back to unexpired heard text");
		} finally {
			quietEngine.stop();
			voiceEngine.stop();
			(globalThis as { WebSocket: unknown }).WebSocket = prevWs;
			(globalThis as { location?: unknown }).location = prevLoc;
			(globalThis as { AudioContext?: unknown }).AudioContext = prevAudioCtx;
		}
	});

	it("preserves engine.heard across multi-turn updates, unchanged streaming updates, surprise resets, and silenced replies (#96 MEDIUM #1)", async () => {
		class MultiTurnAudioContext {
			state: AudioContextState = "running";
			onstatechange: (() => void) | null = null;
			currentTime = 0;
			destination = { connect() {}, disconnect() {} };
			async resume() {}
			async close() {
				this.state = "closed";
			}
			createOscillator() {
				return {
					type: "sine",
					frequency: { setValueAtTime() {} },
					onended: null,
					connect() {},
					disconnect() {},
					start() {},
					stop() {},
				};
			}
			createGain() {
				return {
					gain: {
						value: 1,
						cancelScheduledValues() {},
						setValueAtTime() {},
						linearRampToValueAtTime() {},
						exponentialRampToValueAtTime() {},
					},
					connect() {},
					disconnect() {},
				};
			}
			createBiquadFilter() {
				return { type: "highpass", frequency: { value: 0 }, connect() {}, disconnect() {} };
			}
			createDynamicsCompressor() {
				return {
					threshold: { value: 0 },
					knee: { value: 0 },
					ratio: { value: 0 },
					attack: { value: 0 },
					release: { value: 0 },
					connect() {},
					disconnect() {},
				};
			}
			createScriptProcessor() {
				return { onaudioprocess: null, connect() {}, disconnect() {} };
			}
			createBuffer(_ch: number, frames: number, rate: number) {
				const data = new Float32Array(frames);
				return { sampleRate: rate, length: frames, duration: frames / rate, getChannelData: () => data };
			}
			createBufferSource() {
				return {
					buffer: null as unknown,
					onended: null as (() => void) | null,
					connect() {},
					disconnect() {},
					start() {},
					stop() {},
				};
			}
		}

		class MultiTurnWebSocket {
			static readonly CONNECTING = 0;
			static readonly OPEN = 1;
			static readonly CLOSING = 2;
			static readonly CLOSED = 3;
			readonly OPEN = 1;
			readyState = 1;
			binaryType = "arraybuffer";
			sent: string[] = [];
			onopen: (() => void) | null = null;
			onmessage: ((ev: { data: unknown }) => void) | null = null;
			onclose: ((ev: { code: number; reason: string }) => void) | null = null;
			onerror: (() => void) | null = null;
			constructor() {
				sockets.push(this);
				queueMicrotask(() => {
					if (this.readyState === 1) this.onopen?.();
				});
			}
			send(data: string): void {
				this.sent.push(data);
			}
			close(): void {
				this.readyState = 3;
			}
			emit(msg: unknown): void {
				this.onmessage?.({ data: JSON.stringify(msg) });
			}
		}

		const sockets: MultiTurnWebSocket[] = [];
		const prevWs = globalThis.WebSocket;
		const prevLoc = (globalThis as { location?: unknown }).location;
		const prevAudioCtx = (globalThis as { AudioContext?: unknown }).AudioContext;
		(globalThis as { WebSocket: unknown }).WebSocket = MultiTurnWebSocket;
		(globalThis as { location: unknown }).location = { origin: "https://example.test" };
		(globalThis as { AudioContext: unknown }).AudioContext = MultiTurnAudioContext;

		const drainAsync = () => new Promise<void>((r) => setTimeout(r, 15));
		let value: ConversationView = { docs: {}, entries: [] } as unknown as ConversationView;
		let emit: ((msg: { kind: "value"; value: ConversationView }) => Promise<void> | void) | undefined;
		let nextId = 0;
		const chat = {
			view: {
				get value() {
					return value;
				},
				watch: async () => ({
					value,
					start(cb: (msg: { kind: "value"; value: ConversationView }) => Promise<void> | void) {
						emit = cb;
					},
					stop: async () => {},
				}),
			},
			run: async <T>(fn: (ctx: Ctx) => Promise<T>) => ({
				kind: "ok" as const,
				value: await fn(BACKGROUND_CONTEXT as unknown as Ctx),
			}),
			send: async () => {},
			stop: async () => ({ restored: [] }),
		};

		const emitAnswer = async (text: string) => {
			nextId += 1;
			value = {
				docs: {},
				entries: [
					...value.entries,
					{
						id: nextId,
						model: [{ role: "assistant", timestamp: 3000 + nextId, content: [{ type: "text", text }] }],
					},
				],
			} as unknown as ConversationView;
			await emit?.({ kind: "value", value });
		};

		const emitLive = async (piLive: Record<string, unknown>) => {
			value = { ...value, docs: { "pi.live": piLive } } as unknown as ConversationView;
			await emit?.({ kind: "value", value });
		};

		const engine = new VoiceEngine(
			{ address: async () => "/x/arcade.gamelab/voice/room/ws/r-multiturn" },
			() => chat as unknown as ReturnType<ConstructorParameters<typeof VoiceEngine>[1]>,
			() => ({ engine: "supertonic", voice: "v1", speed: 1, language: "en" }),
			() => {},
			() => true,
		);

		const finishInflightTts = (ws: MultiTurnWebSocket) => {
			for (const raw of ws.sent.splice(0)) {
				const msg = JSON.parse(raw) as { type?: string; id?: string };
				if (msg.type === "speak" && msg.id) {
					ws.emit({ type: "tts_done", id: msg.id, cancelled: false });
				}
			}
		};

		try {
			engine.startSpeakerOnly();
			await drainAsync();
			const ws = sockets.at(-1)!;

			// Turn 1 & Turn 2 complete (with TTS finished) -> conversation has 2 prior post-baseline replies
			await emitAnswer("First reply");
			await drainAsync();
			finishInflightTts(ws);
			assert.equal(engine.lastReplyText, "First reply");
			await emitAnswer("Second reply");
			await drainAsync();
			finishInflightTts(ws);
			assert.equal(engine.lastReplyText, "Second reply");

			// Turn 3: Child speaks -> thinking/working updates with entries [1, 2] MUST NOT ping-pong or wipe `heard`
			ws.emit({ type: "final", text: "Make it purple", ms: 100 });
			assert.equal(engine.heard, "Make it purple");
			await emitLive({ run: { id: "r3" } });
			await drainAsync();
			assert.equal(
				engine.heard,
				"Make it purple",
				"multi-turn thinking update must not ping-pong prior replies and wipe heard",
			);
			assert.equal(engine.lastReplyText, "Second reply");

			await emitLive({ run: { id: "r3" }, tools: [{ name: "editGame" }] });
			await drainAsync();
			assert.equal(engine.heard, "Make it purple", "tool progress update must keep heard visible");

			// Turn 3 actual new reply clears `heard` and updates `lastReplyText`
			await emitAnswer("Purple power!");
			await drainAsync();
			finishInflightTts(ws);
			assert.equal(engine.lastReplyText, "Purple power!");
			assert.equal(engine.heard, undefined, "new Turn 3 reply text must clear heard");

			// Unchanged open streaming reply (not speaking yet, not skipped) across a `pi.live` tool update must NOT wipe `heard`
			await emitLive({
				run: { id: "r4" },
				generation: {
					message: { role: "assistant", timestamp: 4001, content: [{ type: "text", text: "Checking game" }] },
				},
			});
			await drainAsync();
			assert.equal(engine.lastReplyText, "Checking game");
			ws.emit({ type: "final", text: "Add lasers", ms: 100 });
			assert.equal(engine.heard, "Add lasers");
			await emitLive({
				run: { id: "r4" },
				tools: [{ name: "saveGame" }],
				generation: {
					message: { role: "assistant", timestamp: 4001, content: [{ type: "text", text: "Checking game" }] },
				},
			});
			await drainAsync();
			assert.equal(engine.heard, "Add lasers", "unchanged open streaming text must not wipe heard");

			// Once the open streaming reply actually changes text, `lastReplyText` updates and `heard` clears
			await emitLive({
				run: { id: "r4" },
				generation: {
					message: {
						role: "assistant",
						timestamp: 4001,
						content: [{ type: "text", text: "Checking game — adding lasers now!" }],
					},
				},
			});
			await drainAsync();
			assert.equal(engine.lastReplyText, "Checking game — adding lasers now!");
			assert.equal(engine.heard, undefined);

			// Silenced reply emitting a trailing token after barge-in/new utterance must NOT wipe `heard`
			ws.emit({ type: "tts_start", id: "4001-0", engine: "supertonic", voice: "v1", sampleRate: 24000 });
			ws.emit({ type: "final", text: "Make it green", ms: 100 });
			assert.equal(engine.heard, "Make it green");
			await emitLive({
				run: { id: "r4" },
				generation: {
					message: {
						role: "assistant",
						timestamp: 4001,
						content: [{ type: "text", text: "Checking game — adding lasers now! Trailing token" }],
					},
				},
			});
			await drainAsync();
			assert.equal(engine.heard, "Make it green", "silenced reply trailing token must not wipe heard");
			assert.equal(engine.lastReplyText, "Checking game — adding lasers now!");

			// playSurpriseReaction() clearing lastReplyText before a spoken utterance must NOT let old entries wipe `heard`
			engine.playSurpriseReaction();
			assert.equal(engine.lastReplyText, undefined);
			ws.emit({ type: "final", text: "Surprise me!", ms: 100 });
			assert.equal(engine.heard, "Surprise me!");
			await emitLive({ run: { id: "r5" } });
			await drainAsync();
			assert.equal(engine.heard, "Surprise me!", "prior replies after playSurpriseReaction must not wipe heard");
			assert.equal(engine.lastReplyText, undefined);
		} finally {
			engine.stop();
			(globalThis as { WebSocket: unknown }).WebSocket = prevWs;
			(globalThis as { location?: unknown }).location = prevLoc;
			(globalThis as { AudioContext?: unknown }).AudioContext = prevAudioCtx;
		}
	});
});

describe("lab-route.ts", () => {
	it("parses and formats all Arcade GameLab routes accurately", () => {
		assert.deepEqual(labRoute.parse([]), { value: MAIN, inner: [] });
		assert.deepEqual(labRoute.parse(["~games", "sub"]), { value: { kind: "main", tab: "games" }, inner: ["sub"] });
		assert.deepEqual(labRoute.parse(["~robot"]), { value: { kind: "main", tab: "robot" }, inner: [] });
		assert.deepEqual(labRoute.parse(["~settings"]), { value: LAB_SETTINGS, inner: [] });
		assert.equal(labRoute.parse(["~settings", "extra"]), undefined);
		assert.deepEqual(labRoute.parse(["~studio"]), { value: LAB_STUDIO, inner: [] });
		assert.deepEqual(labRoute.parse(["~child"]), { value: { kind: "child" }, inner: [] });
		assert.deepEqual(labRoute.parse(["~game", "starhop1"]), {
			value: { kind: "game", game: "starhop1" as GameId },
			inner: [],
		});
		assert.equal(labRoute.parse(["~game"]), undefined);
		assert.equal(labRoute.parse(["~game", "../bad"]), undefined);

		assert.deepEqual(labRoute.format(MAIN), []);
		assert.deepEqual(labRoute.format({ kind: "main", tab: "games" }), ["~games"]);
		assert.deepEqual(labRoute.format(LAB_STUDIO), ["~studio"]);
		assert.deepEqual(labRoute.format({ kind: "game", game: "starhop1" as GameId }), ["~game", "starhop1"]);
	});
});
