// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Marsmensch <928334+Marsmensch@users.noreply.github.com>
// Streaming Markdown-to-speech chunker, clean display text stripper, configurable TTS pronunciation rules,
// and 4-language (EN, DE, ES, JA) stop commands. Zero hardcoded personal robot names!

import { escapeRegExp } from "../audit.ts";
import type { TtsPronunciationRule, VoiceResponseSpeed } from "../contract.ts";
import { normalizeLocale, type SupportedLocale } from "../messages.ts";

const SENTENCE_END =
	/(?:(?<![!?…])[!?…]+["')\]]*(?=\s)|(?<!\.)\.+["')\]]*(?=\s)|[。！？]+[」』）"')\]]*(?=\s|[^\s」』）"')\]。！？]))/g;
const FIRST_CLAUSE_END = /(?:[,:;—–]+(?=\s)|[、]+(?=\s|[^\s、]))/g;
const ABBREVIATION =
	/(?:^|[\s(])(?:e\.g|i\.e|etc|vs|approx|e\.g\.|i\.e\.|Mr|Mrs|Ms|Dr|Prof|No|cf|z\.\s*B|bzw|usw|ca|Nr|inkl|evtl|min|max|d\.\s*h|u\.\s*a|v\.\s*a|o\.\s*ä|s\.\s*o|Sr|Sra|Srta|Ud|Uds|p\.\s*ej|ej)\.$/i;
const SPACED_ABBREV_FIRST_DE = /(?:^|[\s(])(?:z|d|u|v|o|s)\.$/i;
const SPACED_ABBREV_FIRST_ES = /(?:^|[\s(])p\.$/i;

function isNonSentenceBoundary(candidate: string, after: string, locale: SupportedLocale): boolean {
	if (ABBREVIATION.test(candidate)) return true;
	if (/^\d+\.$/.test(candidate)) return true;
	if (locale === "de" && /(?:^|\s)\d{1,3}\.$/.test(candidate)) return true;
	if (SPACED_ABBREV_FIRST_DE.test(candidate) && /^\s*(?:$|(?:B|h|a|ä|o)(?:\.|$))/i.test(after)) return true;
	if (SPACED_ABBREV_FIRST_ES.test(candidate) && /^\s*(?:$|ej(?:\.|$))/i.test(after)) return true;
	return false;
}

type PronunciationRule = readonly [RegExp, string | ((match: string) => string)];

/** Generic German gaming glossary so German TTS pronounces common English arcade loanwords naturally. */
const DE_GAMING_GLOSSARY: readonly PronunciationRule[] = [
	[/\bGame\s*Lab\b/gi, "Gäim-Läb"],
	[/\bGame\s*Over\b/gi, "Gäim Ohwer"],
	[/\bHighscores?\b/gi, (m) => (m.toLowerCase().endsWith("s") ? "Haiskors" : "Haiskor")],
	[/\bPower[- ]?Ups?\b/gi, (m) => (m.toLowerCase().endsWith("s") ? "Pauer-Aps" : "Pauer-Ap")],
	[/\bLevel[- ]?Ups?\b/gi, (m) => (m.toLowerCase().endsWith("s") ? "Lewel-Aps" : "Lewel-Ap")],
	[/\bUpgrades?\b/gi, (m) => (m.toLowerCase().endsWith("s") ? "Apgräids" : "Apgräid")],
	[/\bUpdates?\b/gi, (m) => (m.toLowerCase().endsWith("s") ? "Apdäits" : "Apdäit")],
	[/\bCheckpoints?\b/gi, (m) => (m.toLowerCase().endsWith("s") ? "Tscheckpoints" : "Tscheckpoint")],
	[/\bCooldowns?\b/gi, (m) => (m.toLowerCase().endsWith("s") ? "Kuhldauns" : "Kuhldaun")],
	[/\bBossfights?\b/gi, (m) => (m.toLowerCase().endsWith("s") ? "Bossfaits" : "Bossfait")],
	[/\bJump\s*(?:and|&)\s*Run\b/gi, "Dschamp änd Ran"],
	[/\bTower[- ]?Defense\b/gi, "Tauer Difens"],
	[/\bStealth\b/gi, "Stelf"],
	[/\bDash\b/gi, "Däsch"],
	[/\bChallenge\b/gi, "Tschellendsch"],
	[/\bRespawn\b/gi, "Rispohn"],
	[/\bSpawn\b/gi, "Spohn"],
	[/\bLoot\b/gi, "Luht"],
	[/\bArcade\b/gi, "Arkäid"],
	[/\bSpace\b/gi, "Späis"],
	[/\bz\.\s*B\./gi, "zum Beispiel"],
	[/\busw\./gi, "und so weiter"],
	[/\bbzw\./gi, "beziehungsweise"],
	[/\bd\.\s*h\./gi, "das heißt"],
	[/\bu\.\s*a\./gi, "unter anderem"],
	[/\s*&\s*/g, " und "],
	[/(\d)\s*%/g, "$1 Prozent"],
];

function buildUnicodeWordRegex(term: string): RegExp {
	const esc = escapeRegExp(term);
	// CJK scripts do not use spaces between words; match directly for CJK terms, Unicode boundaries otherwise.
	if (/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u.test(term)) {
		return new RegExp(esc, "giu");
	}
	return new RegExp(`(?<![\\p{L}\\p{N}_])${esc}(?![\\p{L}\\p{N}_])`, "giu");
}

/**
 * Applies configurable TTS pronunciation rules (generic German gaming glossary plus user-configured
 * `spokenRobotName` and Studio `ttsDictionary` overrides, with user overrides taking precedence and
 * protected from glossary rewrites). Applied ONLY on TTS synthesis, NEVER on displayed text!
 */
export function normalizeForTts(
	text: string,
	options?: {
		readonly language?: string;
		readonly robotName?: string;
		readonly spokenRobotName?: string;
		readonly dictionary?: readonly TtsPronunciationRule[];
	},
): string {
	let out = text;
	const lang = (options?.language ?? "en").toLowerCase();
	const protectedSpans: string[] = [];
	let sentinelStart = "\uE000";
	while (out.includes(sentinelStart)) sentinelStart += "\uE000";
	const sentinelEnd = "\uE001";
	const protect = (replacement: string): string => {
		const idx = protectedSpans.length;
		protectedSpans.push(replacement);
		return `${sentinelStart}${idx}${sentinelEnd}`;
	};

	const robot = (options?.robotName ?? "").trim();
	const spoken = (options?.spokenRobotName ?? "").trim();
	if (robot && spoken && robot.toLowerCase() !== spoken.toLowerCase()) {
		out = out.replace(buildUnicodeWordRegex(robot), () => protect(spoken));
	}
	for (const rule of options?.dictionary ?? []) {
		if (!lang.startsWith(rule.locale.toLowerCase())) continue;
		const pat = rule.pattern.trim();
		if (!pat) continue;
		out = out.replace(buildUnicodeWordRegex(pat), () => protect(rule.replacement));
	}
	if (lang.startsWith("de")) {
		for (const [pattern, replacement] of DE_GAMING_GLOSSARY) {
			out =
				typeof replacement === "function" ? out.replace(pattern, replacement) : out.replace(pattern, replacement);
		}
	}
	if (protectedSpans.length > 0) {
		const restoreRe = new RegExp(`${escapeRegExp(sentinelStart)}(\\d+)${escapeRegExp(sentinelEnd)}`, "g");
		out = out.replace(restoreRe, (_m, idx) => protectedSpans[Number(idx)] ?? "");
	}
	return out.replace(/\s+/g, " ").trim();
}

function stripMarkdownCore(markdown: string, joinWith: " " | "\n"): string {
	const withoutFences = markdown.replace(/```[\s\S]*?```|~~~[\s\S]*?~~~/g, " ");
	const kept = withoutFences
		.split("\n")
		.filter((line) => !/^\s*\|.*\|\s*$/.test(line) && !/^\s*[-*_]{3,}\s*$/.test(line))
		.map((line) =>
			line
				.replace(/^\s*#{1,6}\s+/, "")
				.replace(/^\s*>\s?/, "")
				.replace(/^\s*([-*+]|\d+[.)])\s+/, ""),
		);
	return kept
		.join(joinWith)
		.replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
		.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
		.replace(/`([^`]*)`/g, "$1")
		.replace(/(\*\*|__|\*|_|~~)/g, "");
}

/** Strips Markdown syntax into clean readable prose for the child's on-screen speech bubble. */
export function stripMarkdownForDisplay(markdown: string): string {
	return stripMarkdownCore(markdown, " ").replace(/\s+/g, " ").trim();
}

const LINK_WORDS: Readonly<Record<SupportedLocale, string>> = {
	en: "a link",
	de: "ein Link",
	es: "un enlace",
	ja: "リンク",
};

/** Strips Markdown into clean prose suitable for TTS (language-aware URL replacement). */
export function speakable(markdown: string, language = "en"): string {
	const linkWord = LINK_WORDS[normalizeLocale(language)];
	return stripMarkdownCore(markdown, "\n")
		.replace(/https?:\/\/\S+/g, linkWord)
		.replace(/[ \t]+/g, " ")
		.replace(/\n{2,}/g, "\n\n")
		.trim();
}

function insideUnclosedFence(markdown: string): boolean {
	let fence: string | undefined;
	for (const line of markdown.split("\n")) {
		const match = /^\s*(`{3,}|~{3,})/.exec(line);
		if (!match) continue;
		const marker = match[1]![0]!;
		if (fence === undefined) fence = marker;
		else if (fence === marker) fence = undefined;
	}
	return fence !== undefined;
}

/** Splits a growing Markdown answer into sentences (with configurable early first-clause flush for low TTFA). */
export class SpeechChunker {
	#emitted = 0;
	#emittedCount = 0;
	readonly #language: string;
	readonly #responseSpeed: VoiceResponseSpeed;

	constructor(language = "en", responseSpeed: VoiceResponseSpeed = "sentence") {
		this.#language = language;
		this.#responseSpeed = responseSpeed;
	}

	#firstClauseMinChars(): number {
		const isJa = normalizeLocale(this.#language) === "ja";
		if (this.#responseSpeed === "fast") return isJa ? 5 : 10;
		if (this.#responseSpeed === "balanced") return isJa ? 10 : 28;
		return Number.POSITIVE_INFINITY;
	}

	feed(markdown: string): string[] {
		if (insideUnclosedFence(markdown)) return [];
		const text = speakable(markdown, this.#language);
		if (text.length <= this.#emitted) return [];
		const tail = text.slice(this.#emitted);
		const out: string[] = [];
		let cursor = 0;

		const locale = normalizeLocale(this.#language);
		const minFirstClause = this.#firstClauseMinChars();
		if (this.#emittedCount === 0 && tail.length >= minFirstClause) {
			// Constrain early clause split strictly before the first real sentence boundary to preserve low TTFA.
			let firstSentenceEnd = Number.POSITIVE_INFINITY;
			SENTENCE_END.lastIndex = 0;
			for (;;) {
				const sentMatch = SENTENCE_END.exec(tail);
				if (sentMatch === null) break;
				const end = sentMatch.index + sentMatch[0].length;
				const sentCandidate = tail.slice(0, end).trim();
				if (!sentCandidate) continue;
				if (isNonSentenceBoundary(sentCandidate, tail.slice(end), locale)) continue;
				firstSentenceEnd = end;
				break;
			}
			FIRST_CLAUSE_END.lastIndex = 0;
			for (;;) {
				const clauseMatch = FIRST_CLAUSE_END.exec(tail);
				if (clauseMatch === null) break;
				const end = clauseMatch.index + clauseMatch[0].length;
				if (end >= firstSentenceEnd) break;
				const candidate = tail.slice(0, end).trim();
				if (candidate.length >= minFirstClause && !/\d,$/.test(candidate)) {
					out.push(candidate);
					this.#emittedCount++;
					cursor = end;
					break;
				}
			}
		}

		SENTENCE_END.lastIndex = cursor;
		for (;;) {
			const match = SENTENCE_END.exec(tail);
			if (match === null) break;
			const end = match.index + match[0].length;
			const candidate = tail.slice(cursor, end).trim();
			if (!candidate) {
				cursor = end;
				continue;
			}
			if (isNonSentenceBoundary(candidate, tail.slice(end), locale)) continue;
			out.push(candidate);
			this.#emittedCount++;
			cursor = end;
		}
		if (cursor === 0) {
			const para = tail.indexOf("\n\n");
			if (para >= 0) {
				const candidate = tail.slice(0, para).trim();
				if (candidate) {
					out.push(candidate);
					this.#emittedCount++;
				}
				cursor = para + 2;
			}
		}
		this.#emitted += cursor;
		return out;
	}

	flush(markdown: string): string[] {
		const emitted = this.feed(markdown);
		const text = speakable(markdown, this.#language);
		if (text.length <= this.#emitted) return emitted;
		const rest = text.slice(this.#emitted).trim();
		this.#emitted = text.length;
		return rest ? [...emitted, rest] : emitted;
	}

	push(markdown: string, final = false): string[] {
		const emitted = this.feed(markdown);
		return final ? [...emitted, ...this.flush(markdown)] : emitted;
	}
}

const STOP_COMMANDS = new Set([
	"stop",
	"stop it",
	"stop talking",
	"be quiet",
	"shut up",
	"quiet",
	"cancel",
	"abort",
	"never mind",
	"nevermind",
	"hold on",
	"pause",
	"enough",
	"stopp",
	"stopp bitte",
	"halt",
	"halt an",
	"hör auf",
	"hoer auf",
	"sei leise",
	"leise",
	"ruhe",
	"abbrechen",
	"abbruch",
	"egal",
	"schon gut",
	"warte",
	"warte mal",
	"genug",
	"reicht",
	// Spanish
	"para",
	"detente",
	"alto",
	"basta",
	"silencio",
	"cállate",
	"callate",
	"cancela",
	"cancelar",
	"espera",
	"suficiente",
	"no importa",
	// Japanese
	"ストップ",
	"とめて",
	"止めて",
	"やめて",
	"静かに",
	"しずかに",
	"キャンセル",
	"待って",
	"まって",
	"もういい",
	"やめる",
]);

/** Whether a short spoken transcript is a stop/cancel command (EN, DE, ES, JA). */
export function isStopCommand(text: string): boolean {
	const normalized = text
		.toLowerCase()
		.replace(/[^\p{L}\s]/gu, " ")
		.replace(/\s+/g, " ")
		.trim();
	return normalized.length > 0 && STOP_COMMANDS.has(normalized);
}
