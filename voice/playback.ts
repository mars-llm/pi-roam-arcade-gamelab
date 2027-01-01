// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Marsmensch <928334+Marsmensch@users.noreply.github.com>
// Web Audio PCM playback scheduler with voice EQ/compressor chain, instant filler handoff,
// adaptive underrun rebuffering, barge-in reference tap, and stalled-context watchdog.

const INITIAL_PREBUFFER_SEC = 0.035;
const SCHEDULE_LEAD_SEC = 0.02;
const REBUFFER_BASE_SEC = 0.08;
const REBUFFER_STEP_SEC = 0.08;
const REBUFFER_MAX_SEC = 0.4;
const FILLER_BREATH_SEC = 0.025;
const HUMAN_PREBUFFER_SEC = 0.15;
const HUMAN_PREBUFFER_STEP_SEC = 0.1;
const HUMAN_PREBUFFER_MAX_SEC = 0.6;
const WATCHDOG_MARGIN_MS = 2000;
const SUSPENDED_WATCHDOG_MS = 1500;
const FADE_OUT_SEC = 0.005;
const FADE_DISCONNECT_MS = 20;
const POST_SPEECH_MIC_GUARD_MS = 500;
const MIN_SAMPLE_RATE = 3000;
const MAX_SAMPLE_RATE = 768000;
const DEFAULT_SAMPLE_RATE = 24000;

function isValidSampleRate(rate: number): boolean {
	return Number.isFinite(rate) && rate >= MIN_SAMPLE_RATE && rate <= MAX_SAMPLE_RATE;
}

export type PlaybackDeps = {
	readonly log: (message: string) => void;
	readonly setMicInputBlockedUntil: (timestampMs: number) => void;
	readonly onSpeakingChange: (speaking: boolean) => void;
	readonly onPlaybackAudio: (samples: Float32Array, sampleRate: number) => void;
	readonly onStalled: (context: AudioContext) => void;
	readonly onContextState: (context: AudioContext) => void;
};

type PcmStreamState = {
	readonly sampleRate: number;
	nextStartSec: number | undefined;
	activeSources: number;
	readonly sources: Set<AudioBufferSourceNode>;
	finishRequested: boolean;
	resolveFinish: (() => void) | undefined;
	readonly chainNodes: readonly AudioNode[];
	readonly outGain: GainNode;
	lastArrivalMs: number | undefined;
	underruns: number;
	chunks: number;
	watchdogTimer: ReturnType<typeof setTimeout> | undefined;
	suspendedWatchdogArmed: boolean;
};

type HumanRelayBus = {
	readonly gain: GainNode;
	readonly nextSec: Map<string, number>;
	readonly leadSec: Map<string, number>;
	readonly activeSources: Set<AudioBufferSourceNode>;
	readonly participantSources: Map<string, Set<AudioBufferSourceNode>>;
};

function decodePcm16Mono(ctx: AudioContext, bytes: Uint8Array, sampleRate: number): AudioBuffer | undefined {
	const frames = Math.floor(bytes.byteLength / 2);
	if (frames < 1 || !isValidSampleRate(sampleRate)) return undefined;
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	const buf = ctx.createBuffer(1, frames, Math.round(sampleRate));
	const ch = buf.getChannelData(0);
	for (let i = 0; i < frames; i++) ch[i] = view.getInt16(i * 2, true) / 32768;
	return buf;
}

function createVoiceFilterChain(
	ctx: AudioContext,
	referenceBus: AudioNode | undefined,
): readonly [BiquadFilterNode, DynamicsCompressorNode, GainNode] {
	// Transparent vocal playback chain: sub-bass rumble filter + gentle peak limiter (no nasal EQ or pumping).
	const hp = ctx.createBiquadFilter();
	hp.type = "highpass";
	hp.frequency.value = 65;

	const limiter = ctx.createDynamicsCompressor();
	limiter.threshold.value = -3;
	limiter.knee.value = 6;
	limiter.ratio.value = 4;
	limiter.attack.value = 0.003;
	limiter.release.value = 0.08;

	const out = ctx.createGain();
	out.gain.value = 0.96;

	hp.connect(limiter);
	limiter.connect(out);
	out.connect(ctx.destination);
	if (referenceBus) out.connect(referenceBus);
	return [hp, limiter, out];
}

export class SpeechPlayback {
	readonly #deps: PlaybackDeps;
	#ctx: AudioContext | undefined;
	#stream: PcmStreamState | undefined;
	#refBus: GainNode | undefined;
	#refTap: ScriptProcessorNode | undefined;
	#humans: HumanRelayBus | undefined;
	readonly #disconnectTimers = new Set<ReturnType<typeof setTimeout>>();

	constructor(deps: PlaybackDeps) {
		this.#deps = deps;
	}

	get existingContext(): AudioContext | undefined {
		return this.#ctx;
	}

	get speaking(): boolean {
		return this.#stream !== undefined;
	}

	/** Returns the shared playback AudioContext, creating it and its barge-in reference tap lazily. */
	context(): AudioContext {
		if (this.#ctx) return this.#ctx;
		const ctx = new AudioContext();
		this.#ctx = ctx;
		ctx.onstatechange = () => {
			this.#deps.onContextState(ctx);
			if (ctx.state === "running" && this.#stream?.suspendedWatchdogArmed) {
				this.#armWatchdog(this.#stream, ctx);
			}
		};

		const refBus = ctx.createGain();
		const tap = ctx.createScriptProcessor(1024, 1, 1);
		const muteSink = ctx.createGain();
		muteSink.gain.value = 0;
		tap.onaudioprocess = (ev) => {
			if (!this.speaking && !(this.#humans && this.#humans.activeSources.size > 0)) return;
			this.#deps.onPlaybackAudio(ev.inputBuffer.getChannelData(0), ev.inputBuffer.sampleRate);
		};
		refBus.connect(tap);
		tap.connect(muteSink);
		muteSink.connect(ctx.destination);
		this.#refBus = refBus;
		this.#refTap = tap;
		this.#deps.onContextState(ctx);
		return ctx;
	}

	/** Opens a new speech playback stream through the voice EQ/compressor chain. */
	startPcmStream(sampleRate: number): void {
		this.#teardownStream(false);
		const ctx = this.context();
		void ctx.resume().catch(() => {});
		const safeRate = isValidSampleRate(sampleRate) ? Math.round(sampleRate) : DEFAULT_SAMPLE_RATE;
		const chainNodes = createVoiceFilterChain(ctx, this.#refBus);
		this.#stream = {
			sampleRate: safeRate,
			nextStartSec: undefined,
			activeSources: 0,
			sources: new Set(),
			finishRequested: false,
			resolveFinish: undefined,
			chainNodes,
			outGain: chainNodes[2],
			lastArrivalMs: undefined,
			underruns: 0,
			chunks: 0,
			watchdogTimer: undefined,
			suspendedWatchdogArmed: false,
		};
		this.#deps.onSpeakingChange(true);
		this.#deps.setMicInputBlockedUntil(0);
		this.#deps.log(`playback stream started (${safeRate} Hz, ctx=${ctx.state})`);
	}

	/** Schedules a pre-decoded instant reaction clip (< 10 ms start) onto the shared voice chain. */
	playInstantFiller(buffer: AudioBuffer): void {
		if (!this.#stream) this.startPcmStream(buffer.sampleRate);
		const stream = this.#stream;
		const ctx = this.#ctx;
		if (!stream || !ctx) return;

		stream.finishRequested = false;
		stream.chunks += 1;

		const startSec = Math.max(ctx.currentTime + 0.01, stream.nextStartSec ?? ctx.currentTime + 0.01);
		this.#scheduleSource(stream, ctx, buffer, startSec);
		stream.nextStartSec = startSec + buffer.duration + FILLER_BREATH_SEC;
		this.#armWatchdog(stream, ctx);
	}

	/** Decodes and queues a PCM16LE mono speech chunk onto the active stream. */
	pushPcmAudio(pcm: Uint8Array, sampleRate?: number): void {
		const stream = this.#stream;
		const ctx = this.#ctx;
		if (!stream || !ctx || pcm.byteLength < 2) return;
		const decoded = decodePcm16Mono(ctx, pcm, sampleRate ?? stream.sampleRate);
		if (!decoded) return;
		this.pushAudioBuffer(decoded, pcm.byteLength);
	}

	/** Schedules a decoded AudioBuffer onto the active stream with adaptive underrun protection. */
	pushAudioBuffer(buffer: AudioBuffer, _byteLength = buffer.length * 2): void {
		const stream = this.#stream;
		const ctx = this.#ctx;
		if (!stream || !ctx) return;

		stream.finishRequested = false;
		stream.chunks += 1;
		stream.lastArrivalMs = performance.now();

		if (stream.nextStartSec === undefined) {
			stream.nextStartSec = ctx.currentTime + INITIAL_PREBUFFER_SEC;
		}
		let startSec = stream.nextStartSec;
		const lateSec = ctx.currentTime + SCHEDULE_LEAD_SEC - startSec;
		if (lateSec > 0) {
			if (stream.activeSources === 0) {
				// Normal sentence gap or post-filler handoff: reset cleanly without penalizing underrun backoff.
				startSec = ctx.currentTime + INITIAL_PREBUFFER_SEC;
			} else {
				stream.underruns += 1;
				const pad = Math.min(REBUFFER_MAX_SEC, REBUFFER_BASE_SEC + (stream.underruns - 1) * REBUFFER_STEP_SEC);
				startSec = ctx.currentTime + pad;
				this.#deps.log(`playback underrun #${stream.underruns} (+${Math.round(pad * 1000)} ms)`);
			}
		}

		this.#scheduleSource(stream, ctx, buffer, startSec);
		stream.nextStartSec = startSec + buffer.duration;
		this.#armWatchdog(stream, ctx);
	}

	/** Keeps an active playback stream open across a pending finish so new audio is not dropped. */
	keepStreamOpen(): void {
		const stream = this.#stream;
		if (!stream) return;
		stream.finishRequested = false;
		const resolve = stream.resolveFinish;
		stream.resolveFinish = undefined;
		resolve?.();
	}

	/** Marks the active stream finished and resolves once all scheduled chunks finish playing. */
	async finishPcmStream(): Promise<void> {
		const stream = this.#stream;
		if (!stream) return;
		stream.finishRequested = true;
		if (stream.activeSources === 0) {
			this.#completeIfDrained(stream);
			return;
		}
		await new Promise<void>((resolve) => {
			const prev = stream.resolveFinish;
			stream.resolveFinish = prev
				? () => {
						prev();
						resolve();
					}
				: resolve;
		});
	}

	/** Stops speech playback immediately and guards the microphone briefly against residual room echo. */
	cancelSpeech(reason: string): void {
		const active = this.speaking;
		this.#teardownStream(false);
		this.#deps.onSpeakingChange(false);
		this.#deps.setMicInputBlockedUntil(Date.now() + POST_SPEECH_MIC_GUARD_MS);
		if (active) this.#deps.log(`playback cancelled: ${reason}`);
	}

	/** Stops speech playback for user barge-in without blocking the microphone. */
	cancelSpeechForBargeIn(): void {
		this.#teardownStream(false);
		this.#deps.onSpeakingChange(false);
		this.#deps.setMicInputBlockedUntil(0);
		this.#deps.log("playback cancelled: barge-in");
	}

	/** Plays relayed microphone audio from another participant on a per-speaker jitter buffer. */
	pushHumanAudio(participant: string, pcm: Uint8Array, sampleRate: number): void {
		if (pcm.byteLength < 2 || !isValidSampleRate(sampleRate)) return;
		const ctx = this.context();
		void ctx.resume().catch(() => {});
		if (ctx.state !== "running") return;
		const buf = decodePcm16Mono(ctx, pcm, sampleRate);
		if (!buf) return;
		if (!this.#humans) {
			const gain = ctx.createGain();
			gain.connect(ctx.destination);
			if (this.#refBus) gain.connect(this.#refBus);
			this.#humans = {
				gain,
				nextSec: new Map(),
				leadSec: new Map(),
				activeSources: new Set(),
				participantSources: new Map(),
			};
		}
		const humans = this.#humans;
		const src = ctx.createBufferSource();
		src.buffer = buf;
		src.connect(humans.gain);
		humans.activeSources.add(src);
		let pSet = humans.participantSources.get(participant);
		if (!pSet) {
			pSet = new Set();
			humans.participantSources.set(participant, pSet);
		}
		pSet.add(src);
		src.onended = () => {
			humans.activeSources.delete(src);
			const set = humans.participantSources.get(participant);
			set?.delete(src);
			if (set && set.size === 0) humans.participantSources.delete(participant);
			try {
				src.disconnect();
			} catch {}
		};

		let startSec = humans.nextSec.get(participant);
		if (startSec === undefined || startSec < ctx.currentTime + SCHEDULE_LEAD_SEC) {
			const late = startSec === undefined ? 0 : ctx.currentTime - startSec;
			let ahead = humans.leadSec.get(participant) ?? HUMAN_PREBUFFER_SEC;
			if (late >= 1) {
				ahead = HUMAN_PREBUFFER_SEC;
			} else if (late > 0 && ahead < HUMAN_PREBUFFER_MAX_SEC) {
				ahead = Math.min(HUMAN_PREBUFFER_MAX_SEC, ahead + HUMAN_PREBUFFER_STEP_SEC);
			}
			humans.leadSec.set(participant, ahead);
			startSec = ctx.currentTime + ahead;
		}
		src.start(startSec);
		humans.nextSec.set(participant, startSec + buf.duration);
	}

	/** Stops and removes jitter-buffer state for a departed remote participant. */
	removeHuman(participant: string): void {
		const humans = this.#humans;
		if (!humans) return;
		const pSet = humans.participantSources.get(participant);
		if (pSet) {
			for (const src of pSet) {
				src.onended = null;
				humans.activeSources.delete(src);
				try {
					src.stop();
				} catch {}
				try {
					src.disconnect();
				} catch {}
			}
			humans.participantSources.delete(participant);
		}
		humans.nextSec.delete(participant);
		humans.leadSec.delete(participant);
		if (humans.activeSources.size === 0 && humans.nextSec.size === 0) {
			try {
				humans.gain.disconnect();
			} catch {}
			this.#humans = undefined;
		}
	}

	/** Releases all audio nodes and closes the AudioContext. */
	close(): void {
		this.#teardownStream(true);
		for (const timer of this.#disconnectTimers) clearTimeout(timer);
		this.#disconnectTimers.clear();
		if (this.#humans) {
			for (const src of this.#humans.activeSources) {
				src.onended = null;
				try {
					src.stop();
				} catch {}
				try {
					src.disconnect();
				} catch {}
			}
			try {
				this.#humans.gain.disconnect();
			} catch {}
			this.#humans = undefined;
		}
		if (this.#refTap) {
			this.#refTap.onaudioprocess = null;
			try {
				this.#refTap.disconnect();
			} catch {}
			this.#refTap = undefined;
		}
		if (this.#refBus) {
			try {
				this.#refBus.disconnect();
			} catch {}
			this.#refBus = undefined;
		}
		if (this.#ctx) this.#ctx.onstatechange = null;
		void this.#ctx?.close().catch(() => {});
		this.#ctx = undefined;
	}

	#scheduleSource(stream: PcmStreamState, ctx: AudioContext, buffer: AudioBuffer, startSec: number): void {
		const src = ctx.createBufferSource();
		src.buffer = buffer;
		src.connect(stream.chainNodes[0] ?? ctx.destination);
		stream.sources.add(src);
		stream.activeSources += 1;
		src.onended = () => {
			stream.sources.delete(src);
			try {
				src.disconnect();
			} catch {}
			stream.activeSources = Math.max(0, stream.activeSources - 1);
			this.#completeIfDrained(stream);
		};
		src.start(startSec);
	}

	#completeIfDrained(stream: PcmStreamState): void {
		if (this.#stream !== stream || !stream.finishRequested || stream.activeSources > 0) return;
		this.#teardownStream(true);
		this.#deps.onSpeakingChange(false);
		this.#deps.setMicInputBlockedUntil(Date.now() + POST_SPEECH_MIC_GUARD_MS);
		this.#deps.log(`playback finished (${stream.chunks} chunks, ${stream.underruns} underruns)`);
	}

	#teardownStream(immediate: boolean): void {
		const stream = this.#stream;
		this.#stream = undefined;
		if (!stream) return;
		clearTimeout(stream.watchdogTimer);
		const ctx = this.#ctx;
		const sources = [...stream.sources];
		stream.sources.clear();
		for (const src of sources) src.onended = null;

		if (!immediate && sources.length > 0 && ctx && ctx.state === "running") {
			const now = ctx.currentTime;
			try {
				stream.outGain.gain.cancelScheduledValues(now);
				stream.outGain.gain.setValueAtTime(stream.outGain.gain.value, now);
				stream.outGain.gain.linearRampToValueAtTime(0.0001, now + FADE_OUT_SEC);
			} catch {}
			for (const src of sources) {
				try {
					src.stop(now + FADE_OUT_SEC);
				} catch {
					try {
						src.stop();
					} catch {}
				}
			}
			const disconnectTimer = setTimeout(() => {
				this.#disconnectTimers.delete(disconnectTimer);
				for (const src of sources) {
					try {
						src.disconnect();
					} catch {}
				}
				for (const node of stream.chainNodes) {
					try {
						node.disconnect();
					} catch {}
				}
			}, FADE_DISCONNECT_MS);
			this.#disconnectTimers.add(disconnectTimer);
		} else {
			for (const src of sources) {
				try {
					src.stop();
				} catch {}
				try {
					src.disconnect();
				} catch {}
			}
			for (const node of stream.chainNodes) {
				try {
					node.disconnect();
				} catch {}
			}
		}
		stream.resolveFinish?.();
	}

	#armWatchdog(stream: PcmStreamState, ctx: AudioContext): void {
		const onWatchdogExpired = () => {
			if (this.#stream !== stream || stream.activeSources === 0) return;
			if (ctx.state === "running" && stream.suspendedWatchdogArmed) {
				this.#armWatchdog(stream, ctx);
				return;
			}
			this.#deps.log(`playback watchdog triggered (ctx=${ctx.state})`);
			this.#teardownStream(true);
			this.#deps.onSpeakingChange(false);
			this.#deps.setMicInputBlockedUntil(Date.now() + POST_SPEECH_MIC_GUARD_MS);
			if (ctx.state !== "running") this.#deps.onStalled(ctx);
		};
		if (ctx.state !== "running") {
			if (stream.suspendedWatchdogArmed) return;
			stream.suspendedWatchdogArmed = true;
			clearTimeout(stream.watchdogTimer);
			stream.watchdogTimer = setTimeout(onWatchdogExpired, SUSPENDED_WATCHDOG_MS);
			return;
		}
		stream.suspendedWatchdogArmed = false;
		clearTimeout(stream.watchdogTimer);
		const remainingMs = Math.max(0, ((stream.nextStartSec ?? ctx.currentTime) - ctx.currentTime) * 1000);
		stream.watchdogTimer = setTimeout(onWatchdogExpired, remainingMs + WATCHDOG_MARGIN_MS);
	}
}
