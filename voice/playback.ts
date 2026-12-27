// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Marsmensch <928334+Marsmensch@users.noreply.github.com>
// Web Audio PCM playback scheduler with voice EQ/compressor chain, instant filler handoff,
// adaptive underrun rebuffering, barge-in reference tap, and stalled-context watchdog.

const INITIAL_PREBUFFER_SEC = 0.06;
const SCHEDULE_LEAD_SEC = 0.02;
const REBUFFER_BASE_SEC = 0.15;
const REBUFFER_STEP_SEC = 0.1;
const REBUFFER_MAX_SEC = 0.5;
const FILLER_BREATH_SEC = 0.025;
const HUMAN_PREBUFFER_SEC = 0.15;
const HUMAN_PREBUFFER_STEP_SEC = 0.1;
const HUMAN_PREBUFFER_MAX_SEC = 0.6;
const WATCHDOG_MARGIN_MS = 2000;
const POST_SPEECH_MIC_GUARD_MS = 500;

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
	finishRequested: boolean;
	resolveFinish: (() => void) | undefined;
	readonly chainNodes: AudioNode[];
	lastArrivalMs: number | undefined;
	underruns: number;
	chunks: number;
	followedFiller: boolean;
	watchdogTimer: ReturnType<typeof setTimeout> | undefined;
};

type HumanRelayBus = {
	readonly gain: GainNode;
	readonly nextSec: Map<string, number>;
	readonly leadSec: Map<string, number>;
};

function decodePcm16Mono(ctx: AudioContext, bytes: Uint8Array, sampleRate: number): AudioBuffer {
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	const frames = Math.floor(bytes.byteLength / 2);
	const buf = ctx.createBuffer(1, frames, sampleRate);
	const ch = buf.getChannelData(0);
	for (let i = 0; i < frames; i++) ch[i] = view.getInt16(i * 2, true) / 32768;
	return buf;
}

function createVoiceFilterChain(ctx: AudioContext, referenceBus: AudioNode | undefined): AudioNode[] {
	const hp = ctx.createBiquadFilter();
	hp.type = "highpass";
	hp.frequency.value = 150;

	const lp = ctx.createBiquadFilter();
	lp.type = "lowpass";
	lp.frequency.value = 7200;

	const presence = ctx.createBiquadFilter();
	presence.type = "peaking";
	presence.frequency.value = 2600;
	presence.Q.value = 0.9;
	presence.gain.value = 3.5;

	const comp = ctx.createDynamicsCompressor();
	comp.threshold.value = -24;
	comp.knee.value = 18;
	comp.ratio.value = 3;
	comp.attack.value = 0.006;
	comp.release.value = 0.12;

	const out = ctx.createGain();
	out.gain.value = 0.98;

	hp.connect(lp);
	lp.connect(presence);
	presence.connect(comp);
	comp.connect(out);
	out.connect(ctx.destination);
	if (referenceBus) out.connect(referenceBus);
	return [hp, lp, presence, comp, out];
}

export class SpeechPlayback {
	readonly #deps: PlaybackDeps;
	#ctx: AudioContext | undefined;
	#stream: PcmStreamState | undefined;
	#refBus: GainNode | undefined;
	#humans: HumanRelayBus | undefined;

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
		ctx.onstatechange = () => this.#deps.onContextState(ctx);

		const refBus = ctx.createGain();
		const tap = ctx.createScriptProcessor(1024, 1, 1);
		const muteSink = ctx.createGain();
		muteSink.gain.value = 0;
		tap.onaudioprocess = (ev) => {
			if (!this.speaking && !this.#humans) return;
			this.#deps.onPlaybackAudio(ev.inputBuffer.getChannelData(0), ev.inputBuffer.sampleRate);
		};
		refBus.connect(tap);
		tap.connect(muteSink);
		muteSink.connect(ctx.destination);
		this.#refBus = refBus;
		this.#deps.onContextState(ctx);
		return ctx;
	}

	/** Opens a new speech playback stream through the voice EQ/compressor chain. */
	startPcmStream(sampleRate: number): void {
		this.#teardownStream(true);
		const ctx = this.context();
		void ctx.resume();
		const chainNodes = createVoiceFilterChain(ctx, this.#refBus);
		this.#stream = {
			sampleRate,
			nextStartSec: undefined,
			activeSources: 0,
			finishRequested: false,
			resolveFinish: undefined,
			chainNodes,
			lastArrivalMs: undefined,
			underruns: 0,
			chunks: 0,
			followedFiller: false,
			watchdogTimer: undefined,
		};
		this.#deps.onSpeakingChange(true);
		this.#deps.setMicInputBlockedUntil(0);
		this.#deps.log(`playback stream started (${sampleRate} Hz, ctx=${ctx.state})`);
	}

	/** Schedules a pre-decoded instant reaction clip (< 10 ms start) onto the shared voice chain. */
	playInstantFiller(buffer: AudioBuffer): void {
		if (!this.#stream) this.startPcmStream(buffer.sampleRate);
		const stream = this.#stream;
		const ctx = this.#ctx;
		if (!stream || !ctx) return;

		stream.finishRequested = false;
		stream.followedFiller = true;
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
		this.pushAudioBuffer(decoded, pcm.byteLength);
	}

	/** Schedules a decoded AudioBuffer onto the active stream with adaptive underrun protection. */
	pushAudioBuffer(buffer: AudioBuffer, _byteLength = buffer.length * 2): void {
		const stream = this.#stream;
		const ctx = this.#ctx;
		if (!stream || !ctx) return;

		stream.finishRequested = false;
		const afterFiller = stream.followedFiller;
		stream.followedFiller = false;
		stream.chunks += 1;
		stream.lastArrivalMs = performance.now();

		if (stream.nextStartSec === undefined) {
			stream.nextStartSec = ctx.currentTime + INITIAL_PREBUFFER_SEC;
		}
		let startSec = stream.nextStartSec;
		const lateSec = ctx.currentTime + SCHEDULE_LEAD_SEC - startSec;
		if (lateSec > 0) {
			if (afterFiller && stream.activeSources === 0) {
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
			stream.resolveFinish = resolve;
		});
	}

	/** Stops speech playback immediately and guards the microphone briefly against residual room echo. */
	cancelSpeech(reason: string): void {
		const active = this.speaking;
		this.#teardownStream(true);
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
		if (pcm.byteLength < 2) return;
		const ctx = this.context();
		void ctx.resume();
		if (!this.#humans) {
			const gain = ctx.createGain();
			gain.connect(ctx.destination);
			if (this.#refBus) gain.connect(this.#refBus);
			this.#humans = { gain, nextSec: new Map(), leadSec: new Map() };
		}
		const buf = decodePcm16Mono(ctx, pcm, sampleRate);
		const src = ctx.createBufferSource();
		src.buffer = buf;
		src.connect(this.#humans.gain);
		src.onended = () => src.disconnect();

		let startSec = this.#humans.nextSec.get(participant);
		if (startSec === undefined || startSec < ctx.currentTime + SCHEDULE_LEAD_SEC) {
			const late = startSec === undefined ? 0 : ctx.currentTime - startSec;
			let ahead = this.#humans.leadSec.get(participant) ?? HUMAN_PREBUFFER_SEC;
			if (late > 0 && late < 1 && ahead < HUMAN_PREBUFFER_MAX_SEC) {
				ahead = Math.min(HUMAN_PREBUFFER_MAX_SEC, ahead + HUMAN_PREBUFFER_STEP_SEC);
			}
			this.#humans.leadSec.set(participant, ahead);
			startSec = ctx.currentTime + ahead;
		}
		src.start(startSec);
		this.#humans.nextSec.set(participant, startSec + buf.duration);
	}

	/** Releases all audio nodes and closes the AudioContext. */
	close(): void {
		this.#teardownStream(true);
		this.#refBus = undefined;
		this.#humans = undefined;
		if (this.#ctx) this.#ctx.onstatechange = null;
		void this.#ctx?.close().catch(() => {});
		this.#ctx = undefined;
	}

	#scheduleSource(stream: PcmStreamState, ctx: AudioContext, buffer: AudioBuffer, startSec: number): void {
		const src = ctx.createBufferSource();
		src.buffer = buffer;
		src.connect(stream.chainNodes[0] ?? ctx.destination);
		stream.activeSources += 1;
		src.onended = () => {
			src.disconnect();
			stream.activeSources -= 1;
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

	#teardownStream(resolveFinish: boolean): void {
		const stream = this.#stream;
		this.#stream = undefined;
		if (!stream) return;
		clearTimeout(stream.watchdogTimer);
		for (const node of stream.chainNodes) node.disconnect();
		if (resolveFinish) stream.resolveFinish?.();
	}

	#armWatchdog(stream: PcmStreamState, ctx: AudioContext): void {
		clearTimeout(stream.watchdogTimer);
		const remainingMs = Math.max(0, ((stream.nextStartSec ?? ctx.currentTime) - ctx.currentTime) * 1000);
		stream.watchdogTimer = setTimeout(() => {
			if (this.#stream !== stream || stream.activeSources === 0) return;
			this.#deps.log(`playback watchdog triggered (ctx=${ctx.state})`);
			this.#teardownStream(true);
			this.#deps.onSpeakingChange(false);
			this.#deps.setMicInputBlockedUntil(Date.now() + POST_SPEECH_MIC_GUARD_MS);
			if (ctx.state !== "running") this.#deps.onStalled(ctx);
		}, remainingMs + WATCHDOG_MARGIN_MS);
	}
}
