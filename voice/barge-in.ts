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
const REF_RATE = 16000;
const PLAYBACK_HISTORY_SEC = 4;
const MIN_DELAY_MS = 0;
const MAX_DELAY_MS = 420;
const COARSE_STEP_SAMPLES = 32; // 2 ms at 16 kHz, refined to 1-sample resolution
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

	readonly #refRing = new Float32Array(REF_RATE * PLAYBACK_HISTORY_SEC);
	readonly #refResampler = new Pcm16kResampler();
	readonly #micResampler = new Pcm16kResampler();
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
		if (sampleRate <= 0 || samples.length === 0) return;
		const cap = this.#refRing.length;
		if (sampleRate === REF_RATE) {
			for (let i = 0; i < samples.length; i++) {
				this.#refRing[this.#refTotal % cap] = samples[i]!;
				this.#refTotal++;
			}
			return;
		}
		const down = this.#refResampler.push(samples, sampleRate);
		for (let i = 0; i < down.length; i++) {
			this.#refRing[this.#refTotal % cap] = down[i]! / 32768;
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
		const normal = this.shouldStreamMicNormally(phase);
		if (normal) {
			this.#prerollCount = 0;
		} else {
			this.#pushPreroll(pcm);
		}
		const rms = frameRms(input);
		const threshold = speechLevel(this.#noiseFloor ?? rms);
		this.#updateNoiseFloor(rms, input.length / Math.max(1, sampleRate));

		// Keep reference ring wall-clock contiguous across silent gaps between utterances.
		if (!ttsSpeaking && this.#refTotal > 0) {
			const padSamples = Math.max(1, Math.round((input.length * REF_RATE) / Math.max(1, sampleRate)));
			const cap = this.#refRing.length;
			for (let i = 0; i < padSamples; i++) {
				this.#refRing[this.#refTotal % cap] = 0;
				this.#refTotal++;
			}
		}

		const needsBargeCheck = !this.#streaming && (phase === "thinking" || phase === "tool" || phase === "speaking");
		let residualRatio: number | undefined;
		if (needsBargeCheck) {
			if (phase === "tool" && !ttsSpeaking) {
				residualRatio = 1;
			} else {
				const mic16k =
					sampleRate === REF_RATE
						? input
						: (() => {
								const down = this.#micResampler.push(input, sampleRate);
								const out = new Float32Array(down.length);
								for (let i = 0; i < down.length; i++) out[i] = down[i]! / 32768;
								return out;
							})();
				residualRatio = this.#computeEchoResidual(mic16k, ttsSpeaking);
			}
		}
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

	#computeEchoResidual(mic16k: Float32Array, ttsSpeaking: boolean): number {
		const n = mic16k.length;
		if (n === 0) return 0;
		// Fail closed during active TTS if playback reference history is not yet warm.
		if (this.#refTotal < n) return ttsSpeaking ? 0 : 1;
		let micMeanSq = 0;
		for (let i = 0; i < n; i++) {
			const s = mic16k[i]!;
			micMeanSq += s * s;
		}
		micMeanSq /= n;
		if (micMeanSq < MIN_SIGNAL_ENERGY) return 0;

		const cap = this.#refRing.length;
		const minLag = Math.round((MIN_DELAY_MS / 1000) * REF_RATE);
		const maxLag = Math.min(Math.round((MAX_DELAY_MS / 1000) * REF_RATE), this.#refTotal - n);
		if (maxLag < minLag) return ttsSpeaking ? 0 : 1;

		const evalLag = (lag: number): { corr: number; residual: number } => {
			const base = this.#refTotal - lag - n;
			let refMeanSq = 0;
			let cross = 0;
			for (let i = 0; i < n; i++) {
				const idx = base + i;
				const r = idx >= 0 && idx < this.#refTotal ? this.#refRing[idx % cap]! : 0;
				refMeanSq += r * r;
				cross += mic16k[i]! * r;
			}
			refMeanSq /= n;
			cross /= n;
			if (refMeanSq < MIN_SIGNAL_ENERGY) return { corr: 0, residual: 1 };
			const corr = Math.abs(cross) / Math.sqrt(refMeanSq * micMeanSq);
			const projected = (cross * cross) / refMeanSq;
			return { corr, residual: Math.max(0, micMeanSq - projected) / micMeanSq };
		};

		let bestLag = minLag;
		let maxCorr = 0;
		let bestResidual = 1;
		for (let lag = minLag; lag <= maxLag; lag += COARSE_STEP_SAMPLES) {
			const { corr, residual } = evalLag(lag);
			if (corr > maxCorr) {
				maxCorr = corr;
				bestResidual = residual;
				bestLag = lag;
			}
		}
		// Fine 1-sample refinement around the best coarse lag (sub-millisecond alignment at 16 kHz).
		const fineStart = Math.max(minLag, bestLag - COARSE_STEP_SAMPLES);
		const fineEnd = Math.min(maxLag, bestLag + COARSE_STEP_SAMPLES);
		for (let lag = fineStart; lag <= fineEnd; lag++) {
			const { corr, residual } = evalLag(lag);
			if (corr > maxCorr) {
				maxCorr = corr;
				bestResidual = residual;
			}
		}
		return bestResidual;
	}
}

/**
 * Stateful anti-aliased mono downsampler (2nd-order Butterworth low-pass at 7.2 kHz + linear interpolation)
 * from arbitrary browser capture sample rates (44.1 / 48 kHz) to 16 kHz PCM16 with click-free phase continuity.
 */
export class Pcm16kResampler {
	#carry = new Float32Array(0);
	#phase = 0;
	#inputRate = 0;
	// 2nd-order Butterworth LPF biquad state (Direct Form II Transposed)
	#b0 = 1;
	#b1 = 0;
	#b2 = 0;
	#a1 = 0;
	#a2 = 0;
	#z1 = 0;
	#z2 = 0;

	#configureFilter(rate: number): void {
		this.#z1 = 0;
		this.#z2 = 0;
		if (rate <= 16000) {
			this.#b0 = 1;
			this.#b1 = 0;
			this.#b2 = 0;
			this.#a1 = 0;
			this.#a2 = 0;
			return;
		}
		const fc = Math.min(7200, rate * 0.45);
		const w0 = (2 * Math.PI * fc) / rate;
		const cosW0 = Math.cos(w0);
		const alpha = Math.sin(w0) / Math.SQRT2;
		const a0 = 1 + alpha;
		this.#b0 = (1 - cosW0) / 2 / a0;
		this.#b1 = (1 - cosW0) / a0;
		this.#b2 = this.#b0;
		this.#a1 = (-2 * cosW0) / a0;
		this.#a2 = (1 - alpha) / a0;
	}

	push(input: Float32Array, rate: number): Int16Array {
		if (rate !== this.#inputRate) {
			this.reset();
			this.#inputRate = rate;
			this.#configureFilter(rate);
		}
		// Apply anti-aliasing LPF before decimation when rate > 16 kHz.
		let filtered: Float32Array;
		if (rate > 16000) {
			filtered = new Float32Array(input.length);
			const b0 = this.#b0;
			const b1 = this.#b1;
			const b2 = this.#b2;
			const a1 = this.#a1;
			const a2 = this.#a2;
			let z1 = this.#z1;
			let z2 = this.#z2;
			for (let i = 0; i < input.length; i++) {
				const x = input[i]!;
				const y = b0 * x + z1;
				z1 = b1 * x - a1 * y + z2;
				z2 = b2 * x - a2 * y;
				filtered[i] = y;
			}
			this.#z1 = z1;
			this.#z2 = z2;
		} else {
			filtered = input;
		}

		const step = rate / 16000;
		const merged = new Float32Array(this.#carry.length + filtered.length);
		merged.set(this.#carry, 0);
		merged.set(filtered, this.#carry.length);

		const outCount = Math.max(0, Math.floor((merged.length - this.#phase) / step));
		const pcm = new Int16Array(outCount);
		for (let i = 0; i < outCount; i++) {
			const pos = this.#phase + i * step;
			const idx = Math.floor(pos);
			const frac = pos - idx;
			const s0 = merged[idx] ?? 0;
			const s1 = merged[Math.min(merged.length - 1, idx + 1)] ?? s0;
			const clamped = Math.max(-1, Math.min(1, s0 + (s1 - s0) * frac));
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
		this.#z1 = 0;
		this.#z2 = 0;
	}
}
