// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Marsmensch <928334+Marsmensch@users.noreply.github.com>
// Unit tests for voice protocol decoding, barge-in interruption, ordered transcript delivery,
// capture policy, answer extraction, and app route parsing/formatting.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ConversationView } from "@earendil-works/pi-roam/v1/web";
import type { GameId } from "../contract.ts";
import { LAB_SETTINGS, LAB_STUDIO, labRoute, MAIN } from "../lab-route.ts";
import { responses } from "../voice/answers.ts";
import { ttsStepsForQuality } from "../voice/engine.ts";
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
		assert.equal(ttsStepsForQuality(undefined), 3);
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
