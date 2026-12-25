// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Marsmensch <928334+Marsmensch@users.noreply.github.com>
// Adaptive acoustic barge-in detector and stateful 16 kHz PCM16 resampler.
// Compares live microphone frames against an adaptive noise floor and a ring buffer
// of recent playback audio so genuine speech interrupts playback without echo loops.

export type BargeInPhase = "inactive" | "listening" | "hearing" | "thinking" | "tool" | "speaking" | "error";

/** Multiplier above the estimated noise floor required to classify a frame as speech. */
export const MARGIN = 3.5;
/** Minimum RMS threshold so silence and faint hiss never trigger speech detection. */
export const MIN_LEVEL = 0.003;
/** Upper RMS cap so quiet room speech still triggers reliably without AGC pumping. */
export const MAX_LEVEL = 0.018;

const FLOOR_DECAY_SEC = 0.3;
const FLOOR_ATTACK_SEC = 8.0;
const PLAYBACK_HISTORY_SEC = 8;
const MIN_DELAY_MS = 20;
const MAX_DELAY_MS = 420;
const DELAY_STEP_MS = 10;
const MIN_SIGNAL_ENERGY = 1e-7;

/** Computes the adaptive RMS trigger level from the current noise floor estimate. */
export function speechLevel(floor: number): number {
	return Math.min(MAX_LEVEL, Math.max(MIN_LEVEL, floor * MARGIN));
}

export type MicLevels = {
	readonly playing: boolean;
	readonly frames: number;
	readonly peakRms: number;
	readonly meanRms: number;
	readonly floor: number;
	readonly level: number;
	readonly residualAtPeak?: number;
	readonly maxResidual?: number;
	readonly candidates: number;
};

export interface BargeInResult {
	triggered: boolean;
	preroll?: Int16Array;
	metrics?: {
		micRms: number;
		residualRatio: number;
	};
}

interface WindowStats {
	frames: number;
	peakRms: number;
	sumSquares: number;
	residualAtPeak?: number;
	maxResidual?: number;
	candidates: number;
}

function frameRms(samples: Float32Array): number {
	if (samples.length === 0) return 0;
	let sum = 0;
	for (let i = 0; i < samples.length; i++) {
		const s = samples[i]!;
		sum += s * s;
	}
	return Math.sqrt(sum / samples.length);
}

/**
 * Buffers microphone audio while the robot speaks or works, and triggers live streaming
 * once consecutive frames exceed both the adaptive noise floor and echo-residual threshold.
 */
export class BargeInDetector {
	readonly #residualThreshold: number;
	readonly #triggerFrames: number;
	readonly #prerollRing: Int16Array;
	#prerollHead = 0;
	#prerollCount = 0;

	#refRate = 0;
	#refRing = new Float32Array(48000 * PLAYBACK_HISTORY_SEC);
	#refTotal = 0;

	#streaming = false;
	#hitStreak = 0;
	#noiseFloor: number | undefined;
	readonly #stats = new Map<boolean, WindowStats>();

	constructor(targetSampleRate: number, residualThreshold = 0.62, triggerFrames = 5) {
		this.#prerollRing = new Int16Array(Math.max(1, targetSampleRate));
		this.#residualThreshold = residualThreshold;
		this.#triggerFrames = triggerFrames;
	}

	get floor(): number {
		return this.#noiseFloor ?? 0;
	}

	takeLevels(): MicLevels[] {
		const currentFloor = this.floor;
		const threshold = speechLevel(currentFloor);
		const out: MicLevels[] = [];
		for (const [playing, w] of this.#stats) {
			out.push({
				playing,
				frames: w.frames,
				peakRms: w.peakRms,
				meanRms: Math.sqrt(w.sumSquares / Math.max(1, w.frames)),
				floor: currentFloor,
				level: threshold,
				...(w.residualAtPeak === undefined ? {} : { residualAtPeak: w.residualAtPeak }),
				...(w.maxResidual === undefined ? {} : { maxResidual: w.maxResidual }),
				candidates: w.candidates,
			});
		}
		this.#stats.clear();
		return out;
	}

	resetStreaming(): void {
		if (this.#streaming) this.#prerollCount = 0;
		this.#streaming = false;
		this.#hitStreak = 0;
	}

	isStreaming(): boolean {
		return this.#streaming;
	}

	shouldStreamMicNormally(phase: BargeInPhase): boolean {
		return phase === "listening" || phase === "hearing";
	}

	handlePlaybackAudio(samples: Float32Array, sampleRate: number): void {
		if (sampleRate <= 0) return;
		if (this.#refRate !== sampleRate) {
			this.#refRate = sampleRate;
			this.#refRing = new Float32Array(sampleRate * PLAYBACK_HISTORY_SEC);
			this.#refTotal = 0;
		}
		const cap = this.#refRing.length;
		for (let i = 0; i < samples.length; i++) {
			this.#refRing[this.#refTotal % cap] = samples[i]!;
			this.#refTotal++;
		}
	}

	observeMic(
		input: Float32Array,
		sampleRate: number,
		pcm: Int16Array,
		phase: BargeInPhase,
		ttsSpeaking: boolean,
	): BargeInResult {
		this.#pushPreroll(pcm);
		const rms = frameRms(input);
		const threshold = speechLevel(this.#noiseFloor ?? rms);
		this.#updateNoiseFloor(rms, input.length / Math.max(1, sampleRate));

		const needsBargeCheck = !this.#streaming && (phase === "thinking" || phase === "tool" || phase === "speaking");
		const residualRatio = !needsBargeCheck
			? undefined
			: phase === "tool" && !ttsSpeaking
				? 1
				: this.#computeEchoResidual(input, sampleRate);
		const isCandidate = residualRatio !== undefined && rms >= threshold && residualRatio >= this.#residualThreshold;
		this.#recordWindow(ttsSpeaking, rms, residualRatio, isCandidate);

		if (residualRatio === undefined) return { triggered: false };
		this.#hitStreak = isCandidate ? this.#hitStreak + 1 : Math.max(0, this.#hitStreak - 1);
		if (this.#hitStreak < this.#triggerFrames) return { triggered: false };

		this.#streaming = true;
		this.#hitStreak = 0;
		return {
			triggered: true,
			preroll: this.#drainPreroll(),
			metrics: { micRms: rms, residualRatio },
		};
	}

	#pushPreroll(pcm: Int16Array): void {
		const cap = this.#prerollRing.length;
		for (let i = 0; i < pcm.length; i++) {
			this.#prerollRing[this.#prerollHead] = pcm[i]!;
			this.#prerollHead = (this.#prerollHead + 1) % cap;
			if (this.#prerollCount < cap) this.#prerollCount++;
		}
	}

	#drainPreroll(): Int16Array {
		const cap = this.#prerollRing.length;
		const len = this.#prerollCount;
		const out = new Int16Array(len);
		const start = (this.#prerollHead - len + cap) % cap;
		for (let i = 0; i < len; i++) {
			out[i] = this.#prerollRing[(start + i) % cap]!;
		}
		return out;
	}

	#updateNoiseFloor(rms: number, durationSec: number): void {
		if (this.#noiseFloor === undefined) {
			this.#noiseFloor = rms;
			return;
		}
		const tau = rms < this.#noiseFloor ? FLOOR_DECAY_SEC : FLOOR_ATTACK_SEC;
		const alpha = 1 - Math.exp(-durationSec / tau);
		this.#noiseFloor += (rms - this.#noiseFloor) * alpha;
	}

	#recordWindow(playing: boolean, rms: number, residual: number | undefined, candidate: boolean): void {
		let w = this.#stats.get(playing);
		if (!w) {
			w = { frames: 0, peakRms: 0, sumSquares: 0, candidates: 0 };
			this.#stats.set(playing, w);
		}
		w.frames++;
		w.sumSquares += rms * rms;
		if (candidate) w.candidates++;
		if (rms >= w.peakRms) {
			w.peakRms = rms;
			if (residual !== undefined) w.residualAtPeak = residual;
		}
		if (residual !== undefined) {
			w.maxResidual = w.maxResidual === undefined ? residual : Math.max(w.maxResidual, residual);
		}
	}

	#computeEchoResidual(input: Float32Array, sampleRate: number): number {
		const n = input.length;
		if (n === 0 || this.#refRate !== sampleRate || this.#refTotal < n) return 1;
		let micMeanSq = 0;
		for (let i = 0; i < n; i++) {
			const s = input[i]!;
			micMeanSq += s * s;
		}
		micMeanSq /= n;
		if (micMeanSq < MIN_SIGNAL_ENERGY) return 0;

		const cap = this.#refRing.length;
		let maxCorr = 0;
		let bestResidual = 1;
		for (let delayMs = MIN_DELAY_MS; delayMs <= MAX_DELAY_MS; delayMs += DELAY_STEP_MS) {
			const lag = Math.round((delayMs / 1000) * sampleRate);
			const base = this.#refTotal - lag - n;
			let refMeanSq = 0;
			let cross = 0;
			for (let i = 0; i < n; i++) {
				const idx = base + i;
				const r = idx >= 0 && idx < this.#refTotal ? this.#refRing[idx % cap]! : 0;
				refMeanSq += r * r;
				cross += input[i]! * r;
			}
			refMeanSq /= n;
			cross /= n;
			if (refMeanSq < MIN_SIGNAL_ENERGY) continue;
			const corr = Math.abs(cross) / Math.sqrt(refMeanSq * micMeanSq);
			if (corr > maxCorr) {
				maxCorr = corr;
				const projected = (cross * cross) / refMeanSq;
				bestResidual = Math.max(0, micMeanSq - projected) / micMeanSq;
			}
		}
		return bestResidual;
	}
}

/**
 * Stateful mono box-filter downsampler from arbitrary browser capture sample rates to 16 kHz PCM16.
 * Preserves fractional phase across consecutive frames so frame boundaries remain click-free.
 */
export class Pcm16kResampler {
	#carry = new Float32Array(0);
	#phase = 0;
	#inputRate = 0;

	push(input: Float32Array, rate: number): Int16Array {
		if (rate !== this.#inputRate) {
			this.reset();
			this.#inputRate = rate;
		}
		const step = rate / 16000;
		const merged = new Float32Array(this.#carry.length + input.length);
		merged.set(this.#carry, 0);
		merged.set(input, this.#carry.length);

		const outCount = Math.max(0, Math.floor((merged.length - this.#phase) / step));
		const pcm = new Int16Array(outCount);
		for (let i = 0; i < outCount; i++) {
			const lo = Math.floor(this.#phase + i * step);
			const hi = Math.min(merged.length, Math.max(lo + 1, Math.floor(this.#phase + (i + 1) * step)));
			let acc = 0;
			for (let j = lo; j < hi; j++) acc += merged[j]!;
			const clamped = Math.max(-1, Math.min(1, acc / (hi - lo)));
			pcm[i] = clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff;
		}

		const nextPos = this.#phase + outCount * step;
		const drop = Math.min(merged.length, Math.floor(nextPos));
		this.#phase = nextPos - drop;
		this.#carry = merged.slice(drop);
		return pcm;
	}

	reset(): void {
		this.#carry = new Float32Array(0);
		this.#phase = 0;
	}
}
