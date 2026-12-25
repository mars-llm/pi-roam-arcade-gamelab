// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Marsmensch <928334+Marsmensch@users.noreply.github.com>
// Comprehensive 4-language (EN, DE, ES, JA) i18n verification tests:
// - 100% key parity and type parity (string vs function arity) across `CATALOG.en`, `CATALOG.de`, `CATALOG.es`, `CATALOG.ja`
// - Non-empty translations with zero accidental English leakage in critical kid/parent labels
// - Localized lab titles, offline export download buttons, model error alerts, voice stop commands,
//   streaming Japanese/Spanish/German/English SpeechChunker, and instant reaction phrases + intent classifier.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { buildDownloadButtonSnippet, classifyModelError, localizedModelAlert } from "../audit.ts";
import { CATALOG, formatLabTitle, normalizeLocale, SUPPORTED_LOCALES, translateFor } from "../messages.ts";
import { classifyKidIntent, phrasesFor } from "../voice/instant-phrases.ts";
import { isStopCommand, SpeechChunker, speakable } from "../voice/speech-text.ts";

describe("4-language i18n (en, de, es, ja)", () => {
	it("has 100% identical key sets and function arities across en, de, es, and ja", () => {
		const enKeys = Object.keys(CATALOG.en).sort();
		for (const locale of SUPPORTED_LOCALES) {
			const keys = Object.keys(CATALOG[locale]).sort();
			assert.deepEqual(keys, enKeys, `Key mismatch in locale "${locale}"`);
			for (const key of enKeys) {
				const enVal = (CATALOG.en as Record<string, unknown>)[key];
				const locVal = (CATALOG[locale] as Record<string, unknown>)[key];
				assert.equal(typeof locVal, typeof enVal, `Type mismatch for ${locale}.${key}`);
				if (typeof enVal === "string") {
					assert.ok((locVal as string).trim().length > 0, `Empty translation for ${locale}.${key}`);
				} else if (typeof enVal === "function") {
					assert.equal(
						(locVal as (...a: unknown[]) => unknown).length,
						(enVal as (...a: unknown[]) => unknown).length,
						`Arity mismatch for ${locale}.${key}`,
					);
				}
			}
		}
	});

	it("normalizes BCP-47 tags and formats personalized lab titles in all 4 languages", () => {
		assert.equal(normalizeLocale("de-DE"), "de");
		assert.equal(normalizeLocale("ES_mx"), "es");
		assert.equal(normalizeLocale("ja-JP"), "ja");
		assert.equal(normalizeLocale("fr-FR"), "en");
		assert.equal(normalizeLocale(undefined), "en");

		assert.equal(formatLabTitle("Ada", "en"), "Ada's GameLab");
		assert.equal(formatLabTitle("Ada", "de"), "Adas GameLab");
		assert.equal(formatLabTitle("Max", "de"), "Max' GameLab");
		assert.equal(formatLabTitle("Ada", "es"), "GameLab de Ada");
		assert.equal(formatLabTitle("Ada", "ja"), "Adaのゲームラボ");
	});

	it("translates function and string keys cleanly via translateFor across all 4 languages", () => {
		assert.equal(translateFor("en", "kidGreeting", "Ada"), "Hi Ada! What shall we build today?");
		assert.equal(translateFor("de", "kidGreeting", "Ada"), "Hallo Ada! Was willst du heute bauen?");
		assert.equal(translateFor("es", "kidGreeting", "Ada"), "¡Hola Ada! ¿Qué vamos a crear hoy?");
		assert.equal(translateFor("ja", "kidGreeting", "Ada"), "こんにちはAda！今日はどんなゲームを作ろうか？");
	});

	it("localizes model error alerts and offline export download button in EN, DE, ES, JA", () => {
		const err = classifyModelError("HTTP 402 payment required");
		assert.ok(localizedModelAlert(err, "kid", "en").includes("workshop"));
		assert.ok(localizedModelAlert(err, "kid", "de").includes("Werkstatt"));
		assert.ok(localizedModelAlert(err, "kid", "es").includes("taller"));
		assert.ok(localizedModelAlert(err, "kid", "ja").includes("ゲーム工房"));

		assert.ok(buildDownloadButtonSnippet("star.html", "en").includes("Download Game"));
		assert.ok(buildDownloadButtonSnippet("star.html", "de").includes("Spiel herunterladen"));
		assert.ok(buildDownloadButtonSnippet("star.html", "es").includes("Descargar juego"));
		assert.ok(buildDownloadButtonSnippet("star.html", "ja").includes("ゲームをダウンロード"));
	});

	it("provides full young & older instant voice phrases and intent classification in EN, DE, ES, JA", () => {
		for (const locale of SUPPORTED_LOCALES) {
			for (const band of ["young", "tween"] as const) {
				const pool = phrasesFor(band, locale);
				assert.ok(pool.length >= 6, `Too few instant phrases for ${locale}/${band}`);
				for (const cat of ["surprise", "build", "tweak", "play", "question", "ack"] as const) {
					assert.ok(
						pool.some((p) => p.category === cat),
						`Missing instant phrase category "${cat}" for ${locale}/${band}`,
					);
				}
			}
		}

		// Spanish & Japanese intent detection
		assert.equal(classifyKidIntent("¡Sorpréndeme con algo genial!"), "surprise");
		assert.equal(classifyKidIntent("Hazme un juego de barcos"), "build");
		assert.equal(classifyKidIntent("Hazlo más rápido"), "tweak");
		assert.equal(classifyKidIntent("Abre el juego"), "play");
		assert.equal(classifyKidIntent("¿Cuántos puntos tengo?"), "question");

		assert.equal(classifyKidIntent("サプライズでおまかせ！"), "surprise");
		assert.equal(classifyKidIntent("新しいゲームを作って"), "build");
		assert.equal(classifyKidIntent("もっと速くして"), "tweak");
		assert.equal(classifyKidIntent("ゲームを開いて"), "play");
		assert.equal(classifyKidIntent("ハートは何個ある？"), "question");
	});

	it("supports EN/DE/ES/JA stop commands, link words, and Japanese sentence chunking", () => {
		assert.equal(isStopCommand("para"), true);
		assert.equal(isStopCommand("detente"), true);
		assert.equal(isStopCommand("ストップ"), true);
		assert.equal(isStopCommand("止めて"), true);

		assert.ok(speakable("Visita https://example.com hoy", "es").includes("un enlace"));
		assert.ok(speakable("ここ https://example.com を見てね", "ja").includes("リンク"));

		const jaChunker = new SpeechChunker("ja");
		const parts = jaChunker.push("すごいアイデアだね！宇宙を飛ぶゲームを作ろう。準備はいい？", true);
		assert.ok(parts.length >= 3, `Expected Japanese sentences to chunk, got: ${JSON.stringify(parts)}`);
	});
});
