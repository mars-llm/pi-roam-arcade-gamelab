// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Marsmensch <928334+Marsmensch@users.noreply.github.com>
// Unit tests for voice/speech-text.ts and voice/instant-phrases.ts:
// - Configurable TTS pronunciation (spokenRobotName + Studio ttsDictionary + DE gaming glossary)
// - Clean display markdown stripping vs. language-aware speakable()
// - Streaming SpeechChunker early first-clause flush
// - Bilingual EN + DE stop commands and instant phrase intent classifier

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { BargeInDetector, Pcm16kResampler } from "../voice/barge-in.ts";
import { classifyKidIntent, phrasesFor } from "../voice/instant-phrases.ts";
import { Interruption, meaningful } from "../voice/interruption.ts";
import {
	isStopCommand,
	normalizeForTts,
	SpeechChunker,
	speakable,
	stripMarkdownForDisplay,
} from "../voice/speech-text.ts";

describe("voice/speech-text.ts", () => {
	it("applies spokenRobotName, Studio ttsDictionary, and German gaming glossary cleanly", () => {
		const de = normalizeForTts("Hey Robo, neues Power-Up im GameLab!", {
			language: "de",
			robotName: "Robo",
			spokenRobotName: "Rohbo",
			dictionary: [{ locale: "de", pattern: "Dash", replacement: "Däsch" }],
		});
		assert.ok(de.includes("Rohbo"));
		assert.ok(de.includes("Pauer-Ap"));
		assert.ok(de.includes("Gäim-Läb"));

		// English text should NOT apply German glossary rules
		const en = normalizeForTts("Hey Byte, collect the Power-Up in GameLab!", {
			language: "en",
			robotName: "Byte",
			spokenRobotName: "Bite",
			dictionary: [{ locale: "en", pattern: "GameLab", replacement: "Game Lab" }],
		});
		assert.ok(en.includes("Bite"));
		assert.ok(en.includes("Power-Up"));
		assert.ok(en.includes("Game Lab"));
	});

	it("strips markdown cleanly for display and uses language-aware link phrasing for TTS", () => {
		const md = "## **Space Hopper**\n- Jump over `meteors`!\nSee https://example.com\n```js\nconst x = 1;\n```";
		const disp = stripMarkdownForDisplay(md);
		assert.ok(!disp.includes("**"));
		assert.ok(!disp.includes("```"));
		assert.ok(disp.includes("Space Hopper"));
		assert.ok(disp.includes("meteors"));

		assert.ok(speakable("Look at https://example.com now", "en").includes("a link"));
		assert.ok(speakable("Schau auf https://example.com nach", "de").includes("ein Link"));
	});

	it("flushes first clause early for low TTFA in fast mode and emits remaining sentences", () => {
		const chunker = new SpeechChunker("en", "fast");
		const first = chunker.feed("Awesome space adventure idea, let us add bouncy stars! Ready to play?");
		assert.deepEqual(first, ["Awesome space adventure idea,", "let us add bouncy stars!"]);
		const tail = chunker.flush("Awesome space adventure idea, let us add bouncy stars! Ready to play? Yes");
		assert.deepEqual(tail, ["Ready to play?", "Yes"]);
	});

	it("preserves split decimal and ellipsis tokens cleanly across streaming chunks", () => {
		const enChunker = new SpeechChunker("en", "fast");
		assert.deepEqual(enChunker.feed("Score is 1"), []);
		assert.deepEqual(enChunker.feed("Score is 1."), []);
		assert.deepEqual(enChunker.feed("Score is 1.5"), []);
		assert.deepEqual(enChunker.feed("Score is 1.5 points!"), []);
		assert.deepEqual(enChunker.feed("Score is 1.5 points! Next"), ["Score is 1.5 points!"]);

		const ellipsisChunker = new SpeechChunker("en", "sentence");
		assert.deepEqual(ellipsisChunker.feed("Wait"), []);
		assert.deepEqual(ellipsisChunker.feed("Wait."), []);
		assert.deepEqual(ellipsisChunker.feed("Wait.."), []);
		assert.deepEqual(ellipsisChunker.feed("Wait..."), []);
		assert.deepEqual(ellipsisChunker.feed("Wait... Go!"), ["Wait..."]);
		assert.deepEqual(ellipsisChunker.flush("Wait... Go!"), ["Go!"]);

		const deDecChunker = new SpeechChunker("de", "fast");
		assert.deepEqual(deDecChunker.feed("Der Boost dauert 1"), []);
		assert.deepEqual(deDecChunker.feed("Der Boost dauert 1,"), []);
		assert.deepEqual(deDecChunker.feed("Der Boost dauert 1,5"), []);
		assert.deepEqual(deDecChunker.flush("Der Boost dauert 1,5 Sekunden!"), ["Der Boost dauert 1,5 Sekunden!"]);
	});

	it("recognizes English and German stop commands", () => {
		assert.equal(isStopCommand("stop"), true);
		assert.equal(isStopCommand("Stopp!"), true);
		assert.equal(isStopCommand("be quiet"), true);
		assert.equal(isStopCommand("hör auf"), true);
		assert.equal(isStopCommand("make the rocket faster"), false);
	});
});

describe("voice/instant-phrases.ts", () => {
	it("returns age-band and language-matched phrases without personal names", () => {
		const youngEn = phrasesFor("young", "en");
		const tweenDe = phrasesFor("tween", "de");
		assert.ok(youngEn.length > 0 && youngEn.every((p) => p.language === "en" && p.tier === "young"));
		assert.ok(tweenDe.length > 0 && tweenDe.every((p) => p.language === "de" && p.tier === "older"));
	});

	it("classifies bilingual kid intents into instant reaction categories", () => {
		assert.equal(classifyKidIntent("Surprise me!"), "surprise");
		assert.equal(classifyKidIntent("Überrasch mich bitte"), "surprise");
		assert.equal(classifyKidIntent("Make the hero jump higher"), "tweak");
		assert.equal(classifyKidIntent("Mach das Spiel schneller"), "tweak");
		assert.equal(classifyKidIntent("Build me a submarine game"), "build");
		assert.equal(classifyKidIntent("Build me a faster racing game"), "build");
		assert.equal(classifyKidIntent("How many hearts do I have?"), "question");
		assert.equal(classifyKidIntent("Start playing it"), "play");
		assert.equal(classifyKidIntent("ok"), "ack");
	});

	it("handles Unicode/Japanese TTS rules, punctuation chunking, and single-kanji barge-in cleanly", () => {
		const ja = normalizeForTts("ロボと遊ぼう！", {
			language: "ja",
			robotName: "ロボ",
			spokenRobotName: "ろぼちゃん",
		});
		assert.ok(ja.includes("ろぼちゃん"));

		// Do not split mid-stream on "3." without trailing whitespace; consume Japanese closing quote after "！"
		const chunker = new SpeechChunker("ja");
		const out = chunker.feed("「すごい！」次のステージへ進もう。");
		assert.deepEqual(out, ["「すごい！」"]);
		assert.deepEqual(chunker.flush("「すごい！」次のステージへ進もう。"), ["次のステージへ進もう。"]);

		const enChunker = new SpeechChunker("en");
		assert.deepEqual(enChunker.feed("Version 3."), []);

		// Single CJK ideograph counts as meaningful interruption
		assert.equal(meaningful("猫"), true);
		assert.equal(meaningful("a"), false);
	});

	it("suppresses playback echo while triggering barge-in on uncorrelated speech and resamples 48 kHz cleanly", () => {
		const resampler = new Pcm16kResampler();
		const frame48 = new Float32Array(1024);
		for (let i = 0; i < frame48.length; i++) frame48[i] = Math.sin((2 * Math.PI * 440 * i) / 48000) * 0.25;
		const pcm1 = resampler.push(frame48, 48000);
		const pcm2 = resampler.push(frame48, 48000);
		const pcm3 = resampler.push(frame48, 48000);
		assert.equal(pcm1.length + pcm2.length + pcm3.length, 1024);

		// Echo-only playback must NOT trigger barge-in
		const detector = new BargeInDetector(16000, 0.62, 3);
		const sampleRate = 16000;
		const toneA = new Float32Array(160);
		const toneB = new Float32Array(160);
		for (let i = 0; i < 160; i++) {
			toneA[i] = Math.sin((2 * Math.PI * 300 * i) / sampleRate) * 0.12;
			toneB[i] = Math.sin((2 * Math.PI * 1150 * i) / sampleRate) * 0.12;
		}
		// Seed quiet floor first
		const quiet = new Float32Array(160);
		const quietPcm = new Int16Array(160);
		for (let f = 0; f < 5; f++) detector.observeMic(quiet, sampleRate, quietPcm, "listening", false);
		// Feed playback reference with 40 ms lag (640 samples)
		for (let f = 0; f < 10; f++) detector.handlePlaybackAudio(toneA, sampleRate);
		const pcmA = new Int16Array(160);
		for (let f = 0; f < 5; f++) {
			const res = detector.observeMic(toneA, sampleRate, pcmA, "speaking", true);
			assert.equal(res.triggered, false, "correlated playback echo must not trigger barge-in");
		}
		// Uncorrelated speech (different frequency) MUST trigger barge-in within 3 frames
		let triggered = false;
		for (let f = 0; f < 4; f++) {
			const res = detector.observeMic(toneB, sampleRate, pcmA, "speaking", true);
			if (res.triggered) {
				triggered = true;
				assert.ok((res.preroll?.length ?? 0) > 0);
				break;
			}
		}
		assert.equal(triggered, true, "uncorrelated speech must trigger barge-in");

		// Cross-rate echo (24 kHz TTS playback vs 48 kHz mic echo) must NOT trigger barge-in
		const crossDetector = new BargeInDetector(16000, 0.62, 3);
		const quiet48 = new Float32Array(480);
		for (let f = 0; f < 5; f++) crossDetector.observeMic(quiet48, 48000, quietPcm, "listening", false);
		const ref24 = new Float32Array(240);
		const echo48 = new Float32Array(480);
		for (let i = 0; i < 240; i++) ref24[i] = Math.sin((2 * Math.PI * 350 * i) / 24000) * 0.15;
		for (let i = 0; i < 480; i++) echo48[i] = Math.sin((2 * Math.PI * 350 * i) / 48000) * 0.15;
		for (let f = 0; f < 10; f++) crossDetector.handlePlaybackAudio(ref24, 24000);
		for (let f = 0; f < 5; f++) {
			const r = crossDetector.observeMic(echo48, 48000, quietPcm, "speaking", true);
			assert.equal(r.triggered, false, "24 kHz TTS echo captured at 48 kHz must not trigger barge-in");
		}
	});

	it("keeps active builds alive on spoken interims (cuts TTS only) and escapes $ replacements in normalizeForTts", () => {
		let cutCount = 0;
		let stopCount = 0;
		const intr = new Interruption({
			state: () => ({ busy: true, speaking: true, chatMode: false, agentName: "Robo", said: () => [] }),
			cutSpeech: () => cutCount++,
			stopRun: () => stopCount++,
			dropStream: () => {},
			log: () => {},
		});
		intr.speechStart();
		intr.interim("make the rocket blue");
		assert.equal(cutCount, 1, "normal speech cuts local TTS playback");
		assert.equal(stopCount, 0, "normal spoken interim must NEVER abort an active game build");

		intr.speechStart();
		intr.interim("stop");
		assert.equal(stopCount, 1, "explicit stop command aborts the busy run");

		const literal = normalizeForTts("Hey Robo", {
			language: "en",
			robotName: "Robo",
			spokenRobotName: "$& $$1",
		});
		assert.equal(literal, "Hey $& $$1");
	});
});
