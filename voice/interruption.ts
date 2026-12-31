// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Marsmensch <928334+Marsmensch@users.noreply.github.com>
// Speech-confirmed barge-in and utterance coordination for Arcade GameLab.
// Acoustic triggers open a candidate stream; real words cut local TTS immediately, while only explicit
// 4-language stop commands abort an active game-building run.

import { isStopCommand } from "./speech-text.ts";

export const CANDIDATE_START_MS = 1500;
export const ENDED_TURN_TIMEOUT_MS = 4500;

export type InterruptionState = {
	readonly busy: boolean;
	readonly speaking: boolean;
	readonly chatMode: boolean;
	readonly agentName: string | undefined;
	readonly said: () => readonly string[];
};

export type InterruptionDeps = {
	readonly state: () => InterruptionState;
	readonly cutSpeech: () => void;
	readonly stopRun: () => void;
	readonly dropStream: () => void;
	readonly log: (message: string) => void;
	readonly now?: () => number;
};

const HESITATION_WORDS = new Set([
	"uh",
	"uhm",
	"um",
	"umm",
	"hm",
	"hmm",
	"mm",
	"mmm",
	"mhm",
	"mm-hmm",
	"uh-huh",
	"ah",
	"oh",
	"eh",
	"er",
	"erm",
	"huh",
	"ha",
]);

function extractContentWords(input: string): string[] {
	const tokens = input.toLowerCase().match(/[\p{L}\p{N}][\p{L}\p{N}'’-]*/gu);
	if (!tokens) return [];
	return tokens.filter((token) => !HESITATION_WORDS.has(token));
}

/** Returns true when `text` contains at least one meaningful word, digit, or CJK character. */
export function meaningful(text: string): boolean {
	return extractContentWords(text).some((w) => w.length > 1 || /[\p{N}\p{Script=Han}]/u.test(w));
}

const HAS_CJK_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;
const CJK_SEQ_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\u30fc\p{N}]+/gu;
const MIN_CJK_ECHO_CHARS = 6;
const CJK_BIGRAM_ECHO_THRESHOLD = 0.75;

function extractCjkText(input: string): string {
	const matches = input.normalize("NFKC").toLowerCase().match(CJK_SEQ_RE);
	return matches ? matches.join("") : "";
}

/**
 * Detects speaker echo: three or more space-delimited words where every word already appeared
 * in recent robot speech, or >= 6 CJK characters matching recent robot speech by substring or
 * bigram overlap. Short replies ("yes", "stop", "止めて") are never rejected as echo.
 */
export function isEcho(text: string, recentRobotSpeech: readonly string[]): boolean {
	if (recentRobotSpeech.length === 0) return false;
	const words = extractContentWords(text);
	if (words.length >= 3) {
		const spoken = new Set<string>();
		for (const line of recentRobotSpeech) {
			for (const w of extractContentWords(line)) spoken.add(w);
		}
		if (words.every((w) => spoken.has(w))) return true;
	}
	if (!HAS_CJK_RE.test(text)) return false;
	const cjk = extractCjkText(text);
	if (cjk.length < MIN_CJK_ECHO_CHARS) return false;
	const spokenCjk = recentRobotSpeech.map(extractCjkText).filter((line) => line.length > 0);
	if (spokenCjk.length === 0) return false;
	if (spokenCjk.some((line) => line.includes(cjk)) || spokenCjk.join("").includes(cjk)) return true;
	const spokenBigrams = new Set<string>();
	for (const line of spokenCjk) {
		for (let i = 0; i + 1 < line.length; i++) spokenBigrams.add(line.slice(i, i + 2));
	}
	let matched = 0;
	const total = cjk.length - 1;
	for (let i = 0; i < total; i++) {
		if (spokenBigrams.has(cjk.slice(i, i + 2))) matched++;
	}
	return matched / total >= CJK_BIGRAM_ECHO_THRESHOLD;
}

type OpenTurn = {
	fromCandidate: boolean;
	speechCut: boolean;
	runStopped: boolean;
	endedAt: number | null;
};

export class Interruption {
	readonly #deps: InterruptionDeps;
	#candidateStartedAt: number | null = null;
	readonly #openTurns: OpenTurn[] = [];
	readonly #bufferedFinals: string[] = [];
	#bufferedStopped = false;

	constructor(deps: InterruptionDeps) {
		this.#deps = deps;
	}

	get pending(): boolean {
		return this.#candidateStartedAt !== null;
	}

	get hasOpenTurns(): boolean {
		return this.#openTurns.length > 0;
	}

	/** Opens a barge-in candidate stream without cutting playback yet. */
	trigger(): void {
		if (this.#candidateStartedAt !== null) return;
		this.#candidateStartedAt = this.#clock();
		this.#deps.log("barge-in candidate opened");
	}

	/** Records a confirmed speech start from the speech service VAD. */
	speechStart(): void {
		this.#openTurns.push({
			fromCandidate: this.#candidateStartedAt !== null,
			speechCut: false,
			runStopped: false,
			endedAt: null,
		});
		this.#candidateStartedAt = null;
	}

	/** Marks the oldest active turn as ended so a missed `final` expires cleanly instead of deadlocking. */
	speechEnd(): void {
		const active = this.#openTurns.find((turn) => turn.endedAt === null);
		if (active) active.endedAt = this.#clock();
	}

	/** Drops the oldest open turn on an STT/room error and flushes any held transcripts if no turns remain. */
	error(): { readonly text: string | undefined; readonly stopped: boolean } {
		const dropped = this.#openTurns.shift();
		if (dropped?.fromCandidate && this.#openTurns.length === 0 && this.#candidateStartedAt === null) {
			this.#cancelCandidate("speech error");
		}
		if (this.#openTurns.length > 0) return { text: undefined, stopped: false };
		return this.#flushBuffered();
	}

	/**
	 * Drops timed-out barge-in candidates (`CANDIDATE_START_MS`) and expires ended turns that never
	 * received a `final` (`ENDED_TURN_TIMEOUT_MS`), flushing any buffered transcripts once unblocked.
	 */
	tick(): { readonly text: string | undefined; readonly stopped: boolean } {
		const now = this.#clock();
		if (this.#candidateStartedAt !== null && now - this.#candidateStartedAt >= CANDIDATE_START_MS) {
			this.#candidateStartedAt = null;
			this.#cancelCandidate("candidate timed out");
		}
		let expiredAny = false;
		let expiredFromCandidate = false;
		while (this.#openTurns.length > 0) {
			const oldest = this.#openTurns[0]!;
			if (oldest.endedAt === null || now - oldest.endedAt < ENDED_TURN_TIMEOUT_MS) break;
			this.#openTurns.shift();
			expiredAny = true;
			expiredFromCandidate ||= oldest.fromCandidate;
		}
		if (expiredAny) {
			this.#deps.log("expired unfinalized speech turn");
			if (expiredFromCandidate && this.#openTurns.length === 0 && this.#candidateStartedAt === null) {
				this.#cancelCandidate("unfinalized turn expired");
			}
			if (this.#openTurns.length === 0) return this.#flushBuffered();
		}
		return { text: undefined, stopped: false };
	}

	/** Evaluates an interim transcript against the newest open turn. */
	interim(text: string): void {
		const newest = this.#openTurns.at(-1);
		if (newest) this.#evaluate(text, newest);
	}

	/**
	 * Completes the oldest open turn. Holds finalized text when a subsequent turn already started so
	 * continuous dictation delivers as one combined message.
	 */
	final(text: string): { readonly text: string | undefined; readonly stopped: boolean } {
		const turn = this.#openTurns.shift() ?? {
			fromCandidate: false,
			speechCut: false,
			runStopped: false,
			endedAt: null,
		};
		const usable = meaningful(text) && (turn.speechCut || turn.runStopped || !this.#isSpeakerEcho(text, turn));
		if (usable) {
			this.#evaluate(text, turn);
			this.#bufferedFinals.push(text);
			this.#bufferedStopped ||= turn.runStopped;
		} else if (turn.fromCandidate) {
			this.#cancelCandidate(text.trim() ? "ignored filler or echo" : "empty transcript");
		} else if (text.trim()) {
			this.#deps.log(`dropped non-speech final (${text.trim().length} chars)`);
		}
		if (this.#openTurns.length > 0) {
			return { text: undefined, stopped: false };
		}
		return this.#flushBuffered();
	}

	/** Clears open turns on mute or disconnect and returns any already-finalized text. */
	reset(): { readonly text: string | undefined; readonly stopped: boolean } {
		this.#candidateStartedAt = null;
		this.#openTurns.length = 0;
		return this.#flushBuffered();
	}

	#evaluate(text: string, turn: OpenTurn): void {
		if (!meaningful(text)) return;
		if (!turn.speechCut && !turn.runStopped && this.#isSpeakerEcho(text, turn)) return;
		const st = this.#deps.state();
		const shouldCut = st.speaking && !turn.speechCut;
		// Keep active game builds running on normal spoken feedback; abort only on explicit stop words.
		const shouldStop = st.busy && isStopCommand(text) && !turn.runStopped && !this.#bufferedStopped;
		if (!shouldCut && !shouldStop) return;
		if (shouldCut) {
			turn.speechCut = true;
			this.#deps.cutSpeech();
		}
		if (shouldStop) {
			turn.runStopped = true;
			this.#deps.stopRun();
		}
		this.#deps.log(
			`speech interrupt (${[shouldCut && "tts-cut", shouldStop && "run-stop"].filter(Boolean).join(", ")})`,
		);
	}

	#isSpeakerEcho(text: string, turn: OpenTurn): boolean {
		const st = this.#deps.state();
		return (st.speaking || turn.fromCandidate) && isEcho(text, st.said());
	}

	#cancelCandidate(reason: string): void {
		this.#deps.log(`barge-in candidate cleared: ${reason}`);
		if (this.#openTurns.length === 0 && this.#candidateStartedAt === null) {
			this.#deps.dropStream();
		}
	}

	#flushBuffered(): { readonly text: string | undefined; readonly stopped: boolean } {
		const joined = this.#bufferedFinals.length > 0 ? this.#bufferedFinals.splice(0).join(" ") : undefined;
		const stopped = this.#bufferedStopped;
		this.#bufferedStopped = false;
		return { text: joined, stopped };
	}

	#clock(): number {
		return this.#deps.now ? this.#deps.now() : Date.now();
	}
}
