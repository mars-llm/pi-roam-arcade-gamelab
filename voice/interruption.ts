// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Marsmensch <928334+Marsmensch@users.noreply.github.com>
// Speech-confirmed barge-in and utterance coordination for Arcade GameLab.
// Acoustic triggers open a candidate stream; real words cut local TTS immediately, while only explicit
// 4-language stop commands abort an active game-building run.

import { isStopCommand } from "./speech-text.ts";

export const CANDIDATE_START_MS = 1500;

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

/**
 * Detects speaker echo: three or more words where every word already appeared in recent robot speech.
 * Short replies ("yes", "stop") are never rejected as echo.
 */
export function isEcho(text: string, recentRobotSpeech: readonly string[]): boolean {
	const words = extractContentWords(text);
	if (words.length < 3) return false;
	const spoken = new Set<string>();
	for (const line of recentRobotSpeech) {
		for (const w of extractContentWords(line)) spoken.add(w);
	}
	return words.every((w) => spoken.has(w));
}

type OpenTurn = {
	fromCandidate: boolean;
	speechCut: boolean;
	runStopped: boolean;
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
		});
		this.#candidateStartedAt = null;
	}

	/** Drops a candidate stream if the room VAD reports no speech before `CANDIDATE_START_MS`. */
	tick(): void {
		if (this.#candidateStartedAt === null) return;
		if (this.#clock() - this.#candidateStartedAt < CANDIDATE_START_MS) return;
		this.#candidateStartedAt = null;
		this.#cancelCandidate("candidate timed out");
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
		const turn = this.#openTurns.shift() ?? { fromCandidate: false, speechCut: false, runStopped: false };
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
