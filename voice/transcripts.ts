// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Marsmensch <928334+Marsmensch@users.noreply.github.com>
// Ordered, idempotent transcript delivery queue with transient retry and stop serialization.

import { isChordError } from "@earendil-works/pi-roam/v1";

export type TranscriptTarget = {
	send(text: string, requestId: string): Promise<unknown>;
	stop(): Promise<{ readonly restored: readonly string[] }>;
};

export type TranscriptOptions = {
	readonly target: () => TranscriptTarget | undefined;
	readonly busy: () => boolean;
	readonly log: (message: string) => void;
	readonly onError: (message: string) => void;
	readonly onChange: () => void;
	readonly limit?: number;
	readonly retryMs?: number;
	readonly carryMs?: number;
	readonly slowMs?: number;
};

type QueuedEntry = {
	text: string;
	readonly requestId: string;
	sentOnce: boolean;
	attempts: number;
	readonly interrupts: boolean;
};

const MAX_ATTEMPTS = 5;
const TRANSIENT_CHORD_CODES = new Set(["unavailable", "gone", "released", "not_ready", "superseded", "aborted"]);

const formatError = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** Every finalized utterance in Arcade GameLab addresses the lab robot directly and steers active builds. */
export function voiceMessage(text: string, _chatMode: boolean, _name?: string): { text: string; interrupts: boolean } {
	return { text, interrupts: false };
}

/** Returns true for transient connection/Chord errors that should be retried with the same requestId. */
export function isTransient(error: unknown): boolean {
	if (typeof error === "object" && error !== null && (error as { nonTransient?: boolean }).nonTransient === true) {
		return false;
	}
	if (!isChordError(error)) return true;
	return TRANSIENT_CHORD_CODES.has(error.code);
}

export class PendingTranscripts {
	readonly #opts: TranscriptOptions;
	readonly #queue: QueuedEntry[] = [];
	readonly #restoredBuffer: string[] = [];
	#generation = 0;
	#flushPromise: Promise<void> | null = null;
	#needsAnotherPass = false;
	#retryTimer: ReturnType<typeof setTimeout> | undefined;
	#carryTimer: ReturnType<typeof setTimeout> | undefined;
	#inFlightStop: Promise<void> | null = null;
	#linkWaiting = false;

	constructor(options: TranscriptOptions) {
		this.#opts = options;
	}

	get size(): number {
		return this.#queue.length;
	}

	get waiting(): number {
		return this.#linkWaiting ? this.#queue.length : 0;
	}

	/** Holds messages restored from an aborted run so they prepend cleanly onto the next utterance. */
	carry(texts: readonly string[]): void {
		const valid = texts.filter((line) => line.trim().length > 0);
		if (valid.length === 0) return;
		const gen = this.#generation;
		this.#restoredBuffer.push(...valid);
		clearTimeout(this.#carryTimer);
		this.#carryTimer = setTimeout(() => {
			if (gen !== this.#generation) return;
			const pending = this.#restoredBuffer.splice(0);
			if (pending.length > 0) this.push(pending.join("\n\n"), false);
		}, this.#opts.carryMs ?? 10_000);
	}

	/** Serializes subsequent sends behind an in-flight stop and captures any withdrawn messages. */
	stopping(stopPromise: Promise<{ readonly restored: readonly string[] }>): void {
		const gen = this.#generation;
		const tracked = stopPromise
			.then(({ restored }) => {
				if (gen !== this.#generation) return;
				if (restored.length > 0) this.#opts.log(`stop restored ${restored.length} queued message(s)`);
				this.carry(restored);
			})
			.catch((err: unknown) => {
				if (gen !== this.#generation) return;
				this.#opts.log(`stop failed: ${formatError(err)}`);
			})
			.finally(() => {
				if (this.#inFlightStop === tracked) this.#inFlightStop = null;
			});
		this.#inFlightStop = tracked;
	}

	/** Enqueues a transcript with a stable UUID so retries never duplicate messages on the server. */
	push(text: string, interrupts = false): void {
		let merged = text;
		if (this.#restoredBuffer.length > 0) {
			clearTimeout(this.#carryTimer);
			merged = [...this.#restoredBuffer.splice(0), text].join("\n\n");
		}
		const maxQueue = this.#opts.limit ?? 10;
		if (this.#queue.length >= maxQueue) {
			const dropIndex = this.#queue.length > 1 ? 1 : 0;
			this.#queue.splice(dropIndex, 1);
			this.#opts.onError("Too many messages waiting; dropped oldest queued entry");
		}
		this.#queue.push({
			text: merged,
			requestId: crypto.randomUUID(),
			sentOnce: false,
			attempts: 0,
			interrupts,
		});
		this.#opts.log(`queued transcript (${this.#queue.length} pending)`);
		void this.flush();
	}

	/** Drains the queue sequentially; concurrent calls schedule one follow-up pass. */
	flush(): Promise<void> {
		clearTimeout(this.#retryTimer);
		this.#retryTimer = undefined;
		if (this.#flushPromise !== null) {
			this.#needsAnotherPass = true;
			return this.#flushPromise;
		}
		this.#flushPromise = this.#drain().finally(() => {
			this.#flushPromise = null;
			this.#opts.onChange();
		});
		return this.#flushPromise;
	}

	/** Cancels timers and drops all pending transcripts when voice mode stops. */
	clear(): void {
		this.#generation += 1;
		clearTimeout(this.#retryTimer);
		clearTimeout(this.#carryTimer);
		this.#retryTimer = undefined;
		this.#carryTimer = undefined;
		this.#inFlightStop = null;
		this.#needsAnotherPass = false;
		this.#restoredBuffer.length = 0;
		if (this.#queue.length > 0) this.#opts.log(`cleared ${this.#queue.length} queued transcript(s)`);
		this.#queue.length = 0;
		this.#linkWaiting = false;
	}

	async #drain(): Promise<void> {
		const { target, busy, log, onError, onChange } = this.#opts;
		do {
			this.#needsAnotherPass = false;
			while (this.#queue.length > 0) {
				const itemGen = this.#generation;
				const head = this.#queue[0]!;
				if (this.#inFlightStop !== null) await this.#inFlightStop;
				if (itemGen !== this.#generation || this.#queue[0] !== head) continue;
				if (!head.sentOnce && this.#restoredBuffer.length > 0) {
					clearTimeout(this.#carryTimer);
					head.text = [...this.#restoredBuffer.splice(0), head.text].join("\n\n");
				}
				const ref = target();
				if (!ref) {
					this.#setWaiting(true);
					log(`waiting for conversation reference (${this.#queue.length} pending)`);
					return;
				}
				const shouldStopFirst = head.interrupts && !head.sentOnce && busy();
				head.sentOnce = true;
				head.attempts += 1;
				const slowTimer = setTimeout(() => {
					if (itemGen !== this.#generation) return;
					log("transcript delivery slow; waiting on link");
					this.#setWaiting(true);
				}, this.#opts.slowMs ?? 5000);
				try {
					if (shouldStopFirst) {
						const stopRes = await ref.stop().catch((err: unknown) => {
							log(`pre-send stop failed: ${formatError(err)}`);
							return undefined;
						});
						if (itemGen !== this.#generation || this.#queue[0] !== head) continue;
						const restored = stopRes?.restored.filter((line) => line.trim().length > 0) ?? [];
						if (restored.length > 0) head.text = [...restored, head.text].join("\n\n");
					}
					await ref.send(head.text, head.requestId);
					if (itemGen !== this.#generation) continue;
					const idx = this.#queue.indexOf(head);
					if (idx >= 0) this.#queue.splice(idx, 1);
					this.#setWaiting(false);
					log(`delivered transcript (${this.#queue.length} pending)`);
				} catch (err) {
					if (itemGen !== this.#generation) return;
					if (isTransient(err) && head.attempts < MAX_ATTEMPTS) {
						log(`transient send error (${head.attempts}/${MAX_ATTEMPTS}): ${formatError(err)}`);
						this.#setWaiting(true);
						if (this.#needsAnotherPass) {
							this.#needsAnotherPass = false;
							continue;
						}
						const retryGen = this.#generation;
						this.#retryTimer = setTimeout(() => {
							if (retryGen !== this.#generation) return;
							void this.flush();
						}, this.#opts.retryMs ?? 3000);
						return;
					}
					const idx = this.#queue.indexOf(head);
					if (idx >= 0) this.#queue.splice(idx, 1);
					if (this.#queue.length === 0) this.#setWaiting(false);
					onError(`Send failed: ${formatError(err)}`);
				} finally {
					clearTimeout(slowTimer);
					onChange();
				}
			}
		} while (this.#needsAnotherPass);
	}

	#setWaiting(next: boolean): void {
		if (this.#linkWaiting === next) return;
		this.#linkWaiting = next;
		this.#opts.onChange();
	}
}
