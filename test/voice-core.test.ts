// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Marsmensch <928334+Marsmensch@users.noreply.github.com>
// Unit tests for voice protocol decoding, barge-in interruption, ordered transcript delivery,
// capture policy, answer extraction, and app route parsing/formatting.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/pi-roam/v1";
import type { ConversationView } from "@earendil-works/pi-roam/v1/web";
import { DEFAULT_VOICE_PROFILE, type GameId } from "../contract.ts";
import { LAB_SETTINGS, LAB_STUDIO, labRoute, MAIN } from "../lab-route.ts";
import { responses } from "../voice/answers.ts";
import { ttsStepsForQuality, VoiceEngine } from "../voice/engine.ts";
import { CANDIDATE_START_MS, Interruption, isEcho, meaningful } from "../voice/interruption.ts";
import { bargeInPhase, echoCancellationFor } from "../voice/policy.ts";
import { AGENT_AUDIO, HUMAN_AUDIO, parseRoomFrame } from "../voice/protocol.ts";
import { SpeechChunker } from "../voice/speech-text.ts";
import { isTransient, PendingTranscripts, voiceMessage } from "../voice/transcripts.ts";

describe("voice/protocol.ts", () => {
	it("decodes even- and odd-length ID binary audio frames with proper PCM alignment", () => {
		// Even ID length ("ab" -> headerEnd=4, no padding)
		const even = new Uint8Array([AGENT_AUDIO, 2, 97, 98, 0x10, 0x20, 0x30, 0x40]);
		const decEven = parseRoomFrame(even);
		assert.ok(decEven);
		assert.equal(decEven.kind, AGENT_AUDIO);
		assert.equal(decEven.id, "ab");
		assert.deepEqual([...decEven.pcm], [0x10, 0x20, 0x30, 0x40]);

		// Odd ID length ("abc" -> headerEnd=5, 1 padding byte -> pcmOffset=6)
		const odd = new Uint8Array([HUMAN_AUDIO, 3, 97, 98, 99, 0x00, 0xaa, 0xbb]);
		const decOdd = parseRoomFrame(odd);
		assert.ok(decOdd);
		assert.equal(decOdd.kind, HUMAN_AUDIO);
		assert.equal(decOdd.id, "abc");
		assert.deepEqual([...decOdd.pcm], [0xaa, 0xbb]);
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
	it("filters fillers and detects 3+ word speaker echoes", () => {
		assert.equal(meaningful("uhm... hmm"), false);
		assert.equal(meaningful("build a space game"), true);
		assert.equal(meaningful("猫"), true);
		assert.equal(isEcho("let us build a space game", ["Let us build a space game together!"]), true);
		assert.equal(isEcho("stop now", ["Stop now please"]), false);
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
	it("delivers transcripts sequentially with stable requestId across transient retries", async () => {
		const seen: Array<{ text: string; requestId: string }> = [];
		let failOnce = true;
		const errors: string[] = [];
		const queue = new PendingTranscripts({
			target: () => ({
				async send(text, requestId) {
					seen.push({ text, requestId });
					if (failOnce) {
						failOnce = false;
						throw new Error("temporary network hiccup");
					}
				},
				async stop() {
					return { restored: ["earlier idea"] };
				},
			}),
			busy: () => false,
			log: () => {},
			onError: (msg) => errors.push(msg),
			onChange: () => {},
			retryMs: 10,
		});

		assert.equal(isTransient(new Error("timeout")), true);
		assert.equal(isTransient({ nonTransient: true }), false);
		assert.deepEqual(voiceMessage("hi", false), { text: "hi", interrupts: true });

		queue.push("make a dragon game");
		await new Promise((r) => setTimeout(r, 45));
		assert.equal(errors.length, 0);
		assert.equal(queue.size, 0);
		assert.equal(seen.length, 2);
		assert.equal(seen[0]!.requestId, seen[1]!.requestId);
		assert.equal(seen[1]!.text, "make a dragon game");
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
	});
});

describe("voice/engine.ts room config race protection", () => {
	it("sends language and voice config on welcome for owners even before conversation producer loads, and never for guests", async () => {
		class FakeWebSocket {
			static readonly OPEN = 1;
			static instances: FakeWebSocket[] = [];
			readonly OPEN = 1;
			readyState = 1;
			binaryType = "arraybuffer";
			sent: string[] = [];
			onopen: (() => void) | null = null;
			onmessage: ((ev: { data: string | ArrayBuffer }) => void) | null = null;
			onerror: (() => void) | null = null;
			onclose: ((ev: { code: number; reason: string }) => void) | null = null;
			readonly url: string;
			constructor(url: string) {
				this.url = url;
				FakeWebSocket.instances.push(this);
			}
			send(data: string) {
				this.sent.push(data);
			}
			close() {
				this.readyState = 3;
			}
			emit(msg: unknown) {
				this.onmessage?.({ data: JSON.stringify(msg) });
			}
		}

		const prevWs = globalThis.WebSocket;
		const prevLoc = (globalThis as { location?: unknown }).location;
		(globalThis as { WebSocket: unknown }).WebSocket = FakeWebSocket;
		(globalThis as { location: unknown }).location = { origin: "https://example.test" };
		try {
			// Case 1: Owner connects before conversation producer is ready (`producer() === false`).
			let producerReady = false;
			let lang = "de";
			const engine = new VoiceEngine(
				{ address: async () => "/x/arcade.gamelab/voice/room/ws/r1" },
				() => undefined,
				() => ({
					engine: "supertonic",
					voice: "supertonic-F2",
					speed: 1,
					language: lang,
					ttsQuality: "high",
				}),
				() => {},
				() => producerReady,
			);
			engine.startSpeakerOnly();
			await new Promise((r) => setTimeout(r, 10));
			const ws = FakeWebSocket.instances.at(-1)!;
			assert.ok(ws);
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

			// Rebinding when producer becomes ready does not spam identical config, but language changes do send.
			producerReady = true;
			engine.rebind();
			assert.equal(ws.sent.length, 1);
			lang = "es";
			engine.voiceChanged();
			const configs2 = ws.sent.map((s) => JSON.parse(s)).filter((m) => m.type === "config");
			assert.equal(configs2.length, 2);
			assert.equal(configs2[1].language, "es");
			engine.stop();

			// Case 2: Read-only guest must never send config.
			const guestEngine = new VoiceEngine(
				{ address: async () => "/x/arcade.gamelab/voice/room/ws/r1" },
				() => undefined,
				() => ({ engine: "supertonic", voice: "supertonic-F2", speed: 1, language: "de" }),
				() => {},
				() => false,
			);
			guestEngine.startSpeakerOnly();
			await new Promise((r) => setTimeout(r, 10));
			const guestWs = FakeWebSocket.instances.at(-1)!;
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

			// Case 3: Streaming answer that later commits with a different timestamp must NEVER be spoken twice!
			let onView: ((v: ConversationView | null) => void) | undefined;
			const fakeView = {
				value: { entries: [], docs: {} } as unknown as ConversationView,
				watch: async () => ({
					value: { entries: [], docs: {} } as unknown as ConversationView,
					start: (cb: (msg: { kind: "value"; value: ConversationView | null }) => Promise<void>) => {
						onView = (v) => void cb({ kind: "value", value: v });
					},
				}),
			};
			const dedupEngine = new VoiceEngine(
				{ address: async () => "/x/arcade.gamelab/voice/room/ws/r1" },
				() => ({
					view: fakeView as unknown as import("../voice/engine.ts").VoiceChat["view"],
					chatMode: false,
					agentName: "Byte",
					run: (async (fn: (ctx: typeof BACKGROUND_CONTEXT) => Promise<unknown>) => ({
						kind: "ok",
						value: await fn(BACKGROUND_CONTEXT),
					})) as unknown as import("../voice/engine.ts").VoiceChat["run"],
					send: async () => {},
					stop: async () => ({ restored: [] }),
				}),
				() => ({ engine: "supertonic", voice: "supertonic-F2", speed: 1, language: "de" }),
				() => {},
				() => true,
			);
			dedupEngine.startSpeakerOnly();
			await new Promise((r) => setTimeout(r, 15));
			const dedupWs = FakeWebSocket.instances.at(-1)!;
			dedupWs.emit({
				type: "welcome",
				room: "p2-arcade-r1",
				you: { id: "p1", name: "Kid", role: "owner", connections: 1, connectionId: "c3" },
				members: [{ id: "p1", name: "Kid", role: "owner", connections: 1 }],
				tts: { engine: "supertonic", voice: "supertonic-F1", speed: null, language: "en" },
				current: null,
				micSampleRate: 16000,
			});
			// Streaming reply arrives with timestamp 1001
			onView?.({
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
			// Committed entry arrives with a drifted timestamp 1002 and identical text
			onView?.({
				entries: [
					{
						id: 1,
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
			dedupEngine.stop();

			// Case 4: Multi-tab BroadcastChannel leader election silences background tab when newer tab activates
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
				const mkChat = (setCb: (fn: (v: ConversationView | null) => void) => void) => ({
					view: {
						value: { entries: [], docs: {} } as unknown as ConversationView,
						watch: async () => ({
							value: { entries: [], docs: {} } as unknown as ConversationView,
							start: (cb: (msg: { kind: "value"; value: ConversationView | null }) => Promise<void>) => {
								setCb((v) => void cb({ kind: "value", value: v }));
							},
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
				const tab1 = new VoiceEngine(
					{ address: async () => "/x/arcade.gamelab/voice/room/ws/r-multi" },
					() =>
						mkChat((fn) => {
							onViewTab1 = fn;
						}),
					() => ({ engine: "supertonic", voice: "supertonic-F2", speed: 1, language: "de" }),
					() => {},
					() => true,
				);
				const tab2 = new VoiceEngine(
					{ address: async () => "/x/arcade.gamelab/voice/room/ws/r-multi" },
					() => undefined,
					() => ({ engine: "supertonic", voice: "supertonic-F2", speed: 1, language: "de" }),
					() => {},
					() => true,
				);
				tab1.startSpeakerOnly();
				await new Promise((r) => setTimeout(r, 10));
				const ws1 = FakeWebSocket.instances.at(-1)!;
				// Opening tab2 claims leadership and silences tab1
				tab2.startSpeakerOnly();
				await new Promise((r) => setTimeout(r, 10));
				onViewTab1?.({
					entries: [
						{
							id: 2,
							model: [{ role: "assistant", timestamp: 2001, content: [{ type: "text", text: "Hallo!" }] }],
						},
					],
					docs: {},
				} as unknown as ConversationView);
				const tab1Speaks = ws1.sent.map((s) => JSON.parse(s)).filter((m) => m.type === "speak");
				assert.equal(tab1Speaks.length, 0, "Background tab must stay silent after newer tab claims leadership");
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
