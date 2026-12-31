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
const PREROLL_MS = 300;
const PLAYBACK_HISTORY_SEC = 4;
const MIN_DELAY_MS = 0;
const MAX_DELAY_MS = 420;
const COARSE_DECIM = 4; // 4-sample low-pass decimation (0.25 ms lag stride at 16 kHz)
const COARSE_TOP_K = 3;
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

function pcmToFloat32IfActive(pcm: Int16Array): Float32Array | undefined {
	if (pcm.length === 0) return undefined;
	let active = false;
	for (let i = 0; i < pcm.length; i++) {
		if (pcm[i] !== 0) {
			active = true;
			break;
		}
	}
	if (!active) return undefined;
	const out = new Float32Array(pcm.length);
	for (let i = 0; i < pcm.length; i++) out[i] = pcm[i]! / 32768;
	return out;
}

/** Stateless linear fallback when a caller passes non-16 kHz Float32 input with an empty/zero `pcm` stub. */
function linearResampleTo16k(input: Float32Array, sampleRate: number): Float32Array {
	if (input.length === 0 || sampleRate <= 0) return new Float32Array(0);
	const step = sampleRate / REF_RATE;
	const outLen = Math.max(1, Math.floor((input.length - 1) / step) + 1);
	const out = new Float32Array(outLen);
	for (let i = 0; i < outLen; i++) {
		const pos = i * step;
		const idx = Math.floor(pos);
		const frac = pos - idx;
		const s0 = input[idx] ?? 0;
		const s1 = input[Math.min(input.length - 1, idx + 1)] ?? s0;
		out[i] = s0 + (s1 - s0) * frac;
	}
	return out;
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
	readonly #refLpRing = new Float32Array(REF_RATE * PLAYBACK_HISTORY_SEC);
	readonly #refResampler = new Pcm16kResampler();
	#refTotal = 0;
	#pushedSinceLastMic = false;

	#streaming = false;
	#hitStreak = 0;
	#noiseFloor: number | undefined;
	readonly #stats = new Map<boolean, WindowStats>();

	constructor(targetSampleRate: number, residualThreshold = 0.62, triggerFrames = 5) {
		this.#prerollRing = new Int16Array(Math.max(1, Math.round((targetSampleRate * PREROLL_MS) / 1000)));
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

	#pushRefSample(sample: number): void {
		const cap = this.#refRing.length;
		const idx = this.#refTotal % cap;
		this.#refRing[idx] = sample;
		let sum = sample;
		const avail = Math.min(COARSE_DECIM - 1, this.#refTotal);
		for (let j = 1; j <= avail; j++) {
			sum += this.#refRing[(this.#refTotal - j) % cap]!;
		}
		this.#refLpRing[idx] = sum / COARSE_DECIM;
		this.#refTotal++;
	}

	handlePlaybackAudio(samples: Float32Array, sampleRate: number): void {
		if (sampleRate <= 0 || samples.length === 0) return;
		this.#pushedSinceLastMic = true;
		if (sampleRate === REF_RATE) {
			for (let i = 0; i < samples.length; i++) {
				this.#pushRefSample(samples[i]!);
			}
			return;
		}
		const down = this.#refResampler.push(samples, sampleRate);
		for (let i = 0; i < down.length; i++) {
			this.#pushRefSample(down[i]! / 32768);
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
		const floorForThreshold = this.#noiseFloor ?? (ttsSpeaking ? MIN_LEVEL / MARGIN : rms);
		const threshold = speechLevel(floorForThreshold);
		// Freeze noise floor adaptation during active TTS so robot playback never pumps threshold up.
		if (!ttsSpeaking) {
			this.#updateNoiseFloor(rms, input.length / Math.max(1, sampleRate));
		}

		// Keep reference ring wall-clock contiguous across silent gaps ONLY when playback tap is inactive.
		const tapActive = this.#pushedSinceLastMic;
		this.#pushedSinceLastMic = false;
		if (!ttsSpeaking && !tapActive && this.#refTotal > 0) {
			const padSamples = Math.max(1, Math.round((input.length * REF_RATE) / Math.max(1, sampleRate)));
			for (let i = 0; i < padSamples; i++) {
				this.#pushRefSample(0);
			}
		}

		const needsBargeCheck = !this.#streaming && (phase === "thinking" || phase === "tool" || phase === "speaking");
		let residualRatio: number | undefined;
		if (needsBargeCheck) {
			if (phase === "tool" && !ttsSpeaking) {
				residualRatio = 1;
			} else {
				const mic16k =
					pcmToFloat32IfActive(pcm) ??
					(sampleRate === REF_RATE
						? input
						: rms >= MIN_LEVEL * 0.5
							? linearResampleTo16k(input, sampleRate)
							: new Float32Array(0));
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
		this.#prerollCount = 0;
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

		// Remove DC offset so microphone bias never corrupts cross-correlation.
		let micMean = 0;
		for (let i = 0; i < n; i++) micMean += mic16k[i]!;
		micMean /= n;
		const mic = new Float32Array(n);
		let micMeanSq = 0;
		for (let i = 0; i < n; i++) {
			const centered = mic16k[i]! - micMean;
			mic[i] = centered;
			micMeanSq += centered * centered;
		}
		micMeanSq /= n;
		if (micMeanSq < MIN_SIGNAL_ENERGY) return 0;

		const cap = this.#refRing.length;
		const minLag = Math.round((MIN_DELAY_MS / 1000) * REF_RATE);
		const maxLag = Math.min(Math.round((MAX_DELAY_MS / 1000) * REF_RATE), this.#refTotal - n);
		if (maxLag < minLag) return ttsSpeaking ? 0 : 1;

		const evalLag = (lag: number): { corr: number; residual: number } => {
			const base = this.#refTotal - lag - n;
			let refSum = 0;
			let refSumSq = 0;
			let cross = 0;
			for (let i = 0; i < n; i++) {
				const idx = base + i;
				const r = idx >= 0 && idx < this.#refTotal ? this.#refRing[idx % cap]! : 0;
				refSum += r;
				refSumSq += r * r;
				cross += mic[i]! * r;
			}
			const refMean = refSum / n;
			const refVar = refSumSq / n - refMean * refMean;
			cross /= n;
			if (refVar < MIN_SIGNAL_ENERGY) return { corr: 0, residual: 1 };
			const corr = Math.abs(cross) / Math.sqrt(refVar * micMeanSq);
			const projected = (cross * cross) / refVar;
			return { corr, residual: Math.max(0, micMeanSq - projected) / micMeanSq };
		};

		// Decimated 4-sample low-pass coarse search (stride = 4 samples = 0.25 ms) never misses broadband speech peaks.
		const nLp = Math.floor(n / COARSE_DECIM);
		const topLags: { lag: number; corr: number }[] = [];
		const pushCandidate = (lag: number, corr: number) => {
			if (corr <= 0) return;
			for (const entry of topLags) {
				if (Math.abs(entry.lag - lag) <= COARSE_DECIM * 2) {
					if (corr > entry.corr) {
						entry.lag = lag;
						entry.corr = corr;
					}
					return;
				}
			}
			if (topLags.length < COARSE_TOP_K) {
				topLags.push({ lag, corr });
				return;
			}
			let minIdx = 0;
			for (let i = 1; i < topLags.length; i++) {
				if (topLags[i]!.corr < topLags[minIdx]!.corr) minIdx = i;
			}
			if (corr > topLags[minIdx]!.corr) topLags[minIdx] = { lag, corr };
		};

		let useLpCoarse = nLp >= 4;
		let micLp: Float32Array | undefined;
		let micLpMeanSq = 0;
		if (useLpCoarse) {
			micLp = new Float32Array(nLp);
			for (let k = 0; k < nLp; k++) {
				const base = k * COARSE_DECIM;
				const v = (mic[base]! + mic[base + 1]! + mic[base + 2]! + mic[base + 3]!) / COARSE_DECIM;
				micLp[k] = v;
				micLpMeanSq += v * v;
			}
			micLpMeanSq /= nLp;
			if (micLpMeanSq < Math.max(MIN_SIGNAL_ENERGY, micMeanSq * 0.05)) useLpCoarse = false;
		}

		if (useLpCoarse && micLp) {
			const offsetEnd = COARSE_DECIM - 1;
			for (let lag = minLag; lag <= maxLag; lag += COARSE_DECIM) {
				const base = this.#refTotal - lag - n + offsetEnd;
				let refSumSq = 0;
				let cross = 0;
				for (let k = 0; k < nLp; k++) {
					const idx = base + k * COARSE_DECIM;
					const r = idx >= 0 && idx < this.#refTotal ? this.#refLpRing[idx % cap]! : 0;
					refSumSq += r * r;
					cross += micLp[k]! * r;
				}
				const refMeanSq = refSumSq / nLp;
				if (refMeanSq < MIN_SIGNAL_ENERGY) continue;
				const corr = Math.abs(cross / nLp) / Math.sqrt(refMeanSq * micLpMeanSq);
				pushCandidate(lag, corr);
			}
		} else {
			// Fallback for very short frames or pure high-frequency tones near 4 kHz null: full-rate stride 4.
			for (let lag = minLag; lag <= maxLag; lag += COARSE_DECIM) {
				const { corr } = evalLag(lag);
				pushCandidate(lag, corr);
			}
		}

		if (topLags.length === 0) topLags.push({ lag: minLag, corr: 0 });

		// Fine 1-sample full-rate refinement around the top coarse peaks (sub-millisecond alignment at 16 kHz).
		let maxCorr = 0;
		let bestResidual = 1;
		for (const cand of topLags) {
			const fineStart = Math.max(minLag, cand.lag - COARSE_DECIM);
			const fineEnd = Math.min(maxLag, cand.lag + COARSE_DECIM);
			for (let lag = fineStart; lag <= fineEnd; lag++) {
				const { corr, residual } = evalLag(lag);
				if (corr > maxCorr) {
					maxCorr = corr;
					bestResidual = residual;
				}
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
		if (merged.length === 0) return new Int16Array(0);

		const avail = merged.length - 1 - this.#phase;
		const outCount = avail < 0 ? 0 : Math.floor(avail / step) + 1;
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
