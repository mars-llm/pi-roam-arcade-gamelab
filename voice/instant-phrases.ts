// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Marsmensch <928334+Marsmensch@users.noreply.github.com>
// Age-band-tailored, allowlisted instant voice reactions (< 10 ms RAM playback) for EN, DE, ES, JA.
// Keyed strictly by `AgeBand` ("young" | "tween" | "teen") and language — zero hardcoded personal names!

import type { AgeBand } from "../contract.ts";
import { normalizeLocale, type SupportedLocale } from "../messages.ts";

export type InstantCategory = "surprise" | "build" | "tweak" | "play" | "question" | "ack";

export type InstantPhrase = {
	readonly id: string;
	readonly tier: "young" | "older";
	readonly language: SupportedLocale;
	readonly category: InstantCategory;
	readonly text: string;
};

export const INSTANT_PHRASES: readonly InstantPhrase[] = [
	// --- Younger tier (age <= 9) · German ---
	{ id: "de-y-surprise-1", tier: "young", language: "de", category: "surprise", text: "Juhu, eine Überraschung!" },
	{
		id: "de-y-surprise-2",
		tier: "young",
		language: "de",
		category: "surprise",
		text: "Oh ja, ich zaubere dir ein neues Spiel!",
	},
	{ id: "de-y-build-1", tier: "young", language: "de", category: "build", text: "Oh, mega Idee!" },
	{ id: "de-y-build-2", tier: "young", language: "de", category: "build", text: "Oh cool, das wird super!" },
	{ id: "de-y-tweak-1", tier: "young", language: "de", category: "tweak", text: "Klar, machen wir sofort!" },
	{ id: "de-y-tweak-2", tier: "young", language: "de", category: "tweak", text: "Auf geht's, das ändere ich!" },
	{ id: "de-y-play-1", tier: "young", language: "de", category: "play", text: "Los geht's!" },
	{ id: "de-y-question-1", tier: "young", language: "de", category: "question", text: "Gute Frage!" },
	{ id: "de-y-ack-1", tier: "young", language: "de", category: "ack", text: "Alles klar!" },
	{ id: "de-y-ack-2", tier: "young", language: "de", category: "ack", text: "Super!" },

	// --- Older tier (age >= 10) · German ---
	{
		id: "de-o-surprise-1",
		tier: "older",
		language: "de",
		category: "surprise",
		text: "Alles klar, Überraschung startet!",
	},
	{
		id: "de-o-surprise-2",
		tier: "older",
		language: "de",
		category: "surprise",
		text: "Nice, ich entwickle was Neues!",
	},
	{ id: "de-o-build-1", tier: "older", language: "de", category: "build", text: "Starke Idee!" },
	{ id: "de-o-build-2", tier: "older", language: "de", category: "build", text: "Cool, da lässt sich was machen!" },
	{ id: "de-o-tweak-1", tier: "older", language: "de", category: "tweak", text: "Guter Punkt, baue ich ein!" },
	{ id: "de-o-tweak-2", tier: "older", language: "de", category: "tweak", text: "Geht klar, passe ich an!" },
	{ id: "de-o-play-1", tier: "older", language: "de", category: "play", text: "Starte ich direkt!" },
	{ id: "de-o-question-1", tier: "older", language: "de", category: "question", text: "Gute Frage!" },
	{ id: "de-o-ack-1", tier: "older", language: "de", category: "ack", text: "Alles klar!" },
	{ id: "de-o-ack-2", tier: "older", language: "de", category: "ack", text: "Verstanden!" },

	// --- Younger tier (age <= 9) · English ---
	{ id: "en-y-surprise-1", tier: "young", language: "en", category: "surprise", text: "Yay, surprise game time!" },
	{
		id: "en-y-surprise-2",
		tier: "young",
		language: "en",
		category: "surprise",
		text: "Ooh, let's invent something super fun!",
	},
	{ id: "en-y-build-1", tier: "young", language: "en", category: "build", text: "Awesome idea!" },
	{ id: "en-y-build-2", tier: "young", language: "en", category: "build", text: "Ooh, that's going to be so cool!" },
	{ id: "en-y-tweak-1", tier: "young", language: "en", category: "tweak", text: "On it right away!" },
	{ id: "en-y-play-1", tier: "young", language: "en", category: "play", text: "Let's play!" },
	{ id: "en-y-question-1", tier: "young", language: "en", category: "question", text: "Great question!" },
	{ id: "en-y-ack-1", tier: "young", language: "en", category: "ack", text: "Got it!" },

	// --- Older tier (age >= 10) · English ---
	{
		id: "en-o-surprise-1",
		tier: "older",
		language: "en",
		category: "surprise",
		text: "Rolling a fresh surprise game!",
	},
	{
		id: "en-o-surprise-2",
		tier: "older",
		language: "en",
		category: "surprise",
		text: "Nice, crafting something original!",
	},
	{ id: "en-o-build-1", tier: "older", language: "en", category: "build", text: "Solid idea!" },
	{ id: "en-o-build-2", tier: "older", language: "en", category: "build", text: "Cool, let's build it!" },
	{ id: "en-o-tweak-1", tier: "older", language: "en", category: "tweak", text: "Good call, updating now!" },
	{ id: "en-o-play-1", tier: "older", language: "en", category: "play", text: "Launching now!" },
	{ id: "en-o-question-1", tier: "older", language: "en", category: "question", text: "Good question!" },
	{ id: "en-o-ack-1", tier: "older", language: "en", category: "ack", text: "Got it!" },

	// --- Younger tier (age <= 9) · Spanish ---
	{ id: "es-y-surprise-1", tier: "young", language: "es", category: "surprise", text: "¡Yupi, hora de una sorpresa!" },
	{
		id: "es-y-surprise-2",
		tier: "young",
		language: "es",
		category: "surprise",
		text: "¡Qué bien, voy a inventar un juego súper divertido!",
	},
	{ id: "es-y-build-1", tier: "young", language: "es", category: "build", text: "¡Qué idea tan genial!" },
	{ id: "es-y-build-2", tier: "young", language: "es", category: "build", text: "¡Uau, eso va a quedar increíble!" },
	{ id: "es-y-tweak-1", tier: "young", language: "es", category: "tweak", text: "¡Claro, lo cambio ahora mismo!" },
	{ id: "es-y-play-1", tier: "young", language: "es", category: "play", text: "¡A jugar!" },
	{ id: "es-y-question-1", tier: "young", language: "es", category: "question", text: "¡Buena pregunta!" },
	{ id: "es-y-ack-1", tier: "young", language: "es", category: "ack", text: "¡Entendido!" },

	// --- Older tier (age >= 10) · Spanish ---
	{
		id: "es-o-surprise-1",
		tier: "older",
		language: "es",
		category: "surprise",
		text: "¡Genial, preparando un juego sorpresa!",
	},
	{
		id: "es-o-surprise-2",
		tier: "older",
		language: "es",
		category: "surprise",
		text: "¡Vamos, diseño algo totalmente nuevo!",
	},
	{ id: "es-o-build-1", tier: "older", language: "es", category: "build", text: "¡Muy buena idea!" },
	{ id: "es-o-build-2", tier: "older", language: "es", category: "build", text: "¡Mola, vamos a construirlo!" },
	{ id: "es-o-tweak-1", tier: "older", language: "es", category: "tweak", text: "¡Buen detalle, lo ajusto ahora!" },
	{ id: "es-o-play-1", tier: "older", language: "es", category: "play", text: "¡Abriendo el juego!" },
	{ id: "es-o-question-1", tier: "older", language: "es", category: "question", text: "¡Buena pregunta!" },
	{ id: "es-o-ack-1", tier: "older", language: "es", category: "ack", text: "¡Listo!" },

	// --- Younger tier (age <= 9) · Japanese ---
	{ id: "ja-y-surprise-1", tier: "young", language: "ja", category: "surprise", text: "わーい、サプライズだね！" },
	{
		id: "ja-y-surprise-2",
		tier: "young",
		language: "ja",
		category: "surprise",
		text: "まかせて！たのしい新作ゲームを作るよ！",
	},
	{ id: "ja-y-build-1", tier: "young", language: "ja", category: "build", text: "すごいアイデアだね！" },
	{ id: "ja-y-build-2", tier: "young", language: "ja", category: "build", text: "わくわくするね、作ろう！" },
	{ id: "ja-y-tweak-1", tier: "young", language: "ja", category: "tweak", text: "わかった、すぐ変えるよ！" },
	{ id: "ja-y-play-1", tier: "young", language: "ja", category: "play", text: "さあ、遊ぼう！" },
	{ id: "ja-y-question-1", tier: "young", language: "ja", category: "question", text: "いい質問だね！" },
	{ id: "ja-y-ack-1", tier: "young", language: "ja", category: "ack", text: "りょうかい！" },

	// --- Older tier (age >= 10) · Japanese ---
	{
		id: "ja-o-surprise-1",
		tier: "older",
		language: "ja",
		category: "surprise",
		text: "よし、オリジナルの新作を考えるよ！",
	},
	{
		id: "ja-o-surprise-2",
		tier: "older",
		language: "ja",
		category: "surprise",
		text: "いいね、サプライズゲームをスタートするよ！",
	},
	{ id: "ja-o-build-1", tier: "older", language: "ja", category: "build", text: "面白いアイデアだね！" },
	{ id: "ja-o-build-2", tier: "older", language: "ja", category: "build", text: "いいね、さっそく作ろう！" },
	{ id: "ja-o-tweak-1", tier: "older", language: "ja", category: "tweak", text: "ナイス提案、調整するよ！" },
	{ id: "ja-o-play-1", tier: "older", language: "ja", category: "play", text: "すぐ起動するよ！" },
	{ id: "ja-o-question-1", tier: "older", language: "ja", category: "question", text: "いい質問だね！" },
	{ id: "ja-o-ack-1", tier: "older", language: "ja", category: "ack", text: "了解！" },
];

export const INSTANT_PHRASE_BY_ID: ReadonlyMap<string, InstantPhrase> = new Map(INSTANT_PHRASES.map((p) => [p.id, p]));

export function phrasesFor(ageBand: AgeBand, language: string | undefined): readonly InstantPhrase[] {
	const lang = normalizeLocale(language);
	const tier: "young" | "older" = ageBand === "young" ? "young" : "older";
	return INSTANT_PHRASES.filter((p) => p.tier === tier && p.language === lang);
}

/** Zero-latency (< 0.1 ms) 4-language intent classifier for instant voice reactions (EN, DE, ES, JA). */
export function classifyKidIntent(transcript: string): InstantCategory {
	const t = transcript.trim().toLowerCase();
	if (!t) return "ack";
	if (
		/(?:^|[^\p{L}])(überrasch|ueberrasch|surprise|zufall|random|irgendwas|sorpréndeme|sorprendeme|sorpresa|aleatorio)/u.test(
			t,
		) ||
		/サプライズ|おまかせ|ランダム/.test(t)
	) {
		return "surprise";
	}
	if (
		t.endsWith("?") ||
		t.endsWith("？") ||
		t.startsWith("¿") ||
		/^(was|wie|wo|warum|wieso|kannst|darf|gibt|welche|what|how|why|can|could|where|which|qué|que|cómo|como|dónde|donde|por\s+qué|puedes|cuántos|cuantos)(?:$|[^\p{L}])/u.test(
			t,
		) ||
		/どうやって|なに|何個|いくつ|できる？|ですか/.test(t)
	) {
		return "question";
	}
	if (
		/(?:^|[^\p{L}])(öffne|oeffne|starte|spiel\s+das|zeig\s+mir|open|launch|start\s+playing|play\s+it|abre|juega|empieza|inicia)/u.test(
			t,
		) ||
		/開いて|ひらいて|遊んで|あそんで|起動|スタート/.test(t)
	) {
		return "play";
	}
	if (
		/(?:^|[^\p{L}])(bau|baue|mach\s+mir|erstell|neues\s+spiel|spiel\s+mit|build|create|make\s+me|new\s+game|crea|hazme|construye|nuevo\s+juego|juego\s+de)/u.test(
			t,
		) ||
		/作って|つくって|新しいゲーム|新作/.test(t)
	) {
		return "build";
	}
	if (
		/(?:^|[^\p{L}])(schneller|langsamer|größer|groesser|kleiner|schwerer|leichter|mehr|weniger|änder|aender|mach\s+es|hinzu|dazu|upgrade|verbesser|reparier|fix|faster|slower|bigger|smaller|harder|easier|higher|lower|add|change|tweak|undo|rückgängig|rápido|rapido|lento|grande|pequeño|difícil|dificil|fácil|facil|mejora|cambia|añade|anade|arregla|deshacer)/u.test(
			t,
		) ||
		/速く|早く|遅く|大きく|小さく|難しく|簡単|増やし|追加|変えて|直して|強化|パワーアップ|戻して/.test(t)
	) {
		return "tweak";
	}
	return "ack";
}
