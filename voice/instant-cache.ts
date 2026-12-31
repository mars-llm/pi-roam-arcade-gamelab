// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Marsmensch <928334+Marsmensch@users.noreply.github.com>
// Client-side RAM cache for pre-warmed instant robot reactions (< 10 ms playback) + WebAudio chimes.
// Only warms when a speech service is actually configured (`speechReady === true`).

import type { WorkspaceId } from "@earendil-works/pi-roam/v1";
import { authHeaders } from "../client-utils.ts";
import { type AgeBand, type RobotId, SAMPLE_PATH, type VoiceChoice } from "../contract.ts";
import { type InstantCategory, type InstantPhrase, phrasesFor } from "./instant-phrases.ts";

export type WarmTarget = {
	readonly workspace: WorkspaceId;
	readonly robot: RobotId;
	readonly ageBand: AgeBand;
	readonly voice: VoiceChoice | null;
	readonly language: string;
};

const WARM_CONCURRENCY = 3;
const MIN_CLIP_BYTES = 128;

export class InstantVoiceCache {
	#signature = "";
	#warmingSignature = "";
	#warmGen = 0;
	#decodeGen = 0;
	#raw = new Map<string, ArrayBuffer>();
	#decoded = new Map<string, AudioBuffer>();
	#decoding = new Map<string, Promise<AudioBuffer | undefined>>();
	#inflight = new Map<string, Promise<ArrayBuffer | undefined>>();
	#phrases: readonly InstantPhrase[] = [];
	#lastPicked = new Map<InstantCategory, string>();
	#warmAbort: AbortController | undefined;

	warm(target: WarmTarget): void {
		const sig = [
			target.workspace,
			target.robot,
			target.ageBand,
			target.language,
			target.voice?.engine ?? "",
			target.voice?.voice ?? "",
			target.voice?.speed ?? 1,
		].join("|");
		if (sig === this.#signature || sig === this.#warmingSignature) return;

		this.#warmAbort?.abort();
		const abort = new AbortController();
		this.#warmAbort = abort;
		const warmGen = ++this.#warmGen;
		this.#decodeGen += 1;
		this.#warmingSignature = sig;
		this.#raw.clear();
		this.#decoded.clear();
		this.#decoding.clear();
		this.#inflight.clear();
		this.#phrases = phrasesFor(target.ageBand, target.language);

		const headers = authHeaders();
		const fetchOne = (phrase: InstantPhrase): Promise<ArrayBuffer | undefined> => {
			const existing = this.#inflight.get(phrase.id);
			if (existing) return existing;
			const url = `${SAMPLE_PATH}/phrase/${target.workspace}/${target.robot}/${phrase.id}`;
			const p = fetch(url, { headers, cache: "reload", signal: abort.signal })
				.then(async (reply) => {
					if (!reply.ok || abort.signal.aborted || warmGen !== this.#warmGen) return undefined;
					const buf = await reply.arrayBuffer();
					if (abort.signal.aborted || warmGen !== this.#warmGen || buf.byteLength <= MIN_CLIP_BYTES)
						return undefined;
					this.#raw.set(phrase.id, buf);
					return buf;
				})
				.catch(() => undefined)
				.finally(() => {
					if (this.#inflight.get(phrase.id) === p) this.#inflight.delete(phrase.id);
				});
			this.#inflight.set(phrase.id, p);
			return p;
		};

		const runPool = async (items: readonly InstantPhrase[], concurrency: number): Promise<number> => {
			let nextIdx = 0;
			let okCount = 0;
			const worker = async () => {
				while (!abort.signal.aborted && warmGen === this.#warmGen) {
					const idx = nextIdx++;
					const item = items[idx];
					if (!item) return;
					if (await fetchOne(item)) okCount++;
				}
			};
			await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker));
			return okCount;
		};

		const priority = this.#phrases.filter((p) => p.category === "surprise" || p.category === "ack");
		const rest = this.#phrases.filter((p) => p.category !== "surprise" && p.category !== "ack");

		void (async () => {
			try {
				// Warm surprise + ack fallback first with bounded concurrency so immediate clicks play instantly.
				let fetched = await runPool(priority, WARM_CONCURRENCY);
				if (abort.signal.aborted || warmGen !== this.#warmGen) return;
				fetched += await runPool(rest, WARM_CONCURRENCY);
				if (!abort.signal.aborted && warmGen === this.#warmGen && fetched > 0) {
					this.#signature = sig;
				}
			} finally {
				if (warmGen === this.#warmGen && this.#warmingSignature === sig) {
					this.#warmingSignature = "";
				}
			}
		})();
	}

	async pick(
		category: InstantCategory,
		context: AudioContext,
	): Promise<{ readonly phrase: InstantPhrase; readonly buffer: AudioBuffer } | undefined> {
		const warmGen = this.#warmGen;
		const decodeGen = this.#decodeGen;
		let pool = this.#phrases.filter((p) => p.category === category && this.#raw.has(p.id));
		if (pool.length === 0) {
			// If a phrase of this category is actively warming right now (e.g. clicked right after load), wait briefly!
			const inflightCat = this.#phrases
				.filter((p) => p.category === category)
				.map((p) => this.#inflight.get(p.id))
				.filter((p): p is Promise<ArrayBuffer | undefined> => p !== undefined)
				.map((p) =>
					p.then((buf) => {
						if (buf === undefined) throw new Error("empty");
						return buf;
					}),
				);
			if (inflightCat.length > 0) {
				let waitTimer: ReturnType<typeof setTimeout> | undefined;
				try {
					await Promise.race([
						Promise.any(inflightCat).catch(() => undefined),
						new Promise<void>((r) => {
							waitTimer = setTimeout(r, 1800);
						}),
					]);
				} finally {
					clearTimeout(waitTimer);
				}
				if (warmGen !== this.#warmGen || decodeGen !== this.#decodeGen) return undefined;
				pool = this.#phrases.filter((p) => p.category === category && this.#raw.has(p.id));
			}
		}
		if (pool.length === 0) pool = this.#phrases.filter((p) => p.category === "ack" && this.#raw.has(p.id));
		if (pool.length === 0) return undefined;

		const last = this.#lastPicked.get(category);
		const candidates = pool.length > 1 && last ? pool.filter((p) => p.id !== last) : pool;
		const chosen = candidates[Math.floor(Math.random() * candidates.length)]!;
		this.#lastPicked.set(category, chosen.id);

		const existing = this.#decoded.get(chosen.id);
		if (existing !== undefined) return { phrase: chosen, buffer: existing };

		let pending = this.#decoding.get(chosen.id);
		if (!pending) {
			const raw = this.#raw.get(chosen.id);
			if (!raw) return undefined;
			pending = context
				.decodeAudioData(raw.slice(0))
				.then((buf) => {
					if (warmGen !== this.#warmGen || decodeGen !== this.#decodeGen) return undefined;
					this.#decoded.set(chosen.id, buf);
					return buf;
				})
				.catch(() => undefined)
				.finally(() => {
					if (this.#decoding.get(chosen.id) === pending) this.#decoding.delete(chosen.id);
				});
			this.#decoding.set(chosen.id, pending);
		}
		const buffer = await pending;
		return buffer && warmGen === this.#warmGen && decodeGen === this.#decodeGen
			? { phrase: chosen, buffer }
			: undefined;
	}

	dropDecoded(): void {
		this.#decodeGen += 1;
		this.#decoded.clear();
		this.#decoding.clear();
	}

	dispose(): void {
		this.#warmGen += 1;
		this.#decodeGen += 1;
		this.#warmAbort?.abort();
		this.#warmAbort = undefined;
		this.#signature = "";
		this.#warmingSignature = "";
		this.#raw.clear();
		this.#decoded.clear();
		this.#decoding.clear();
		this.#inflight.clear();
	}
}

export function playVoiceChime(context: AudioContext, kind: "listen-start" | "surprise" | "ack"): void {
	try {
		const now = context.currentTime + 0.01;
		const notes =
			kind === "surprise" ? [523.25, 659.25, 783.99] : kind === "ack" ? [587.33, 783.99] : [523.25, 659.25];
		const step = kind === "surprise" ? 0.065 : kind === "ack" ? 0.045 : 0.055;
		const dur = kind === "surprise" ? 0.14 : kind === "ack" ? 0.09 : 0.11;
		const peak = kind === "ack" ? 0.045 : 0.075;
		notes.forEach((freq, idx) => {
			const osc = context.createOscillator();
			const gain = context.createGain();
			osc.type = "sine";
			osc.frequency.setValueAtTime(freq, now + idx * step);
			gain.gain.setValueAtTime(0.0001, now + idx * step);
			gain.gain.exponentialRampToValueAtTime(peak, now + idx * step + 0.014);
			gain.gain.exponentialRampToValueAtTime(0.0001, now + idx * step + dur);
			osc.connect(gain);
			gain.connect(context.destination);
			osc.onended = () => {
				try {
					osc.disconnect();
					gain.disconnect();
				} catch {}
			};
			osc.start(now + idx * step);
			osc.stop(now + idx * step + dur + 0.01);
		});
	} catch {
		// Non-fatal chime failure
	}
}
