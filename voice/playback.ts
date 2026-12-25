// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Marsmensch <928334+Marsmensch@users.noreply.github.com>
// Speech output: one PCM stream per spoken answer, scheduled back-to-back on the playback AudioContext through
// a voice EQ/compressor chain (high-pass 150 Hz, low-pass 7.2 kHz, +3.5 dB presence at 2.6 kHz, compressor, gain 0.98)
// and fed to the barge-in reference bus (covering both agent speech and other room participants).
// Adaptive underrun rebuffering + a stalled-context watchdog keep playback crisp on mobile & Chromebook browsers.

// Low-latency 100 ms initial prebuffer (down from 400 ms, saving 300 ms per reply);
// adaptive `pcmRebufferSeconds` still protects automatically if Wi-Fi ever jitters.
const pcmInitialPrebufferSeconds = 0.1;
/** How far ahead a person's audio is scheduled when its stream starts: room relay jitter. */
const humanPrebufferSeconds = 0.15;
/** Each underrun of a person's audio adds this much delay, up to the most: a jittery link settles on enough. */
const humanPrebufferStepSeconds = 0.1;
const humanPrebufferMaxSeconds = 0.6;
const pcmScheduleLeadSeconds = 0.02;
/**
 * After an underrun of the agent's speech, the next chunk is scheduled this far ahead (more with each underrun, up to
 * the most), so the chunks after it join without gaps instead of each arriving just too late.
 */
const pcmRebufferSeconds = 0.15;
const pcmRebufferStepSeconds = 0.1;
const pcmRebufferMaxSeconds = 0.5;
/** A stream not finished this long after its last scheduled audio is taken as finished. */
const WATCHDOG_SLACK_MS = 2000;

export type PlaybackDeps = {
	log: (message: string) => void;
	setMicInputBlockedUntil: (time: number) => void;
	onSpeakingChange: (speaking: boolean) => void;
	onPlaybackAudio: (samples: Float32Array, sampleRate: number) => void;
	/** The watchdog ended a stream whose context does not run. */
	onStalled: (context: AudioContext) => void;
	/** The playback context changed state (also called once when it is created). */
	onContextState: (context: AudioContext) => void;
};

interface ActivePcmStream {
	generation: number;
	sampleRate: number;
	nextPlayTime: number | undefined;
	pendingSources: number;
	doneRequested: boolean;
	finishResolve: (() => void) | undefined;
	nodes: AudioNode[];
	lastChunkWallTime: number | undefined;
	underruns: number;
	chunks: number;
	afterFiller: boolean;
	watchdog: ReturnType<typeof setTimeout> | undefined;
}

export class SpeechPlayback {
	readonly #deps: PlaybackDeps;
	#audioContext: AudioContext | undefined;
	#ttsGeneration = 0;
	#activePcmStream: ActivePcmStream | undefined;
	/** What plays into the barge-in reference (Pi and people); created with the context. */
	#reference: AudioNode | undefined;
	/** People's audio: their bus, and when each one's next chunk starts (on the context's clock). */
	#humans: { bus: GainNode; next: Map<string, number>; delay: Map<string, number> } | undefined;

	constructor(deps: PlaybackDeps) {
		this.#deps = deps;
	}

	/** The playback context, created on first use. */
	context(): AudioContext {
		if (this.#audioContext) return this.#audioContext;
		const context = new AudioContext();
		this.#audioContext = context;
		context.onstatechange = () => this.#deps.onContextState(context);
		// Playback tap on the shared audio bus so the barge-in detector can cancel speaker echo.
		const reference = context.createGain();
		const referenceTap = context.createScriptProcessor(1024, 1, 1);
		const silentReference = context.createGain();
		silentReference.gain.value = 0;
		referenceTap.onaudioprocess = (event) => {
			if (!this.speaking && this.#humans === undefined) return;
			const input = event.inputBuffer.getChannelData(0);
			this.#deps.onPlaybackAudio(input, event.inputBuffer.sampleRate);
		};
		reference.connect(referenceTap);
		referenceTap.connect(silentReference);
		silentReference.connect(context.destination);
		this.#reference = reference;
		this.#deps.onContextState(context);
		return context;
	}

	/** The playback context if it exists (for diagnostics and resuming). */
	get existingContext(): AudioContext | undefined {
		return this.#audioContext;
	}

	/** A stream is open: speech is scheduled or more is expected. */
	get speaking(): boolean {
		return this.#activePcmStream !== undefined;
	}

	#clearActivePcmStream(resolveFinished: boolean): void {
		const stream = this.#activePcmStream;
		this.#activePcmStream = undefined;
		if (!stream) return;
		clearTimeout(stream.watchdog);
		for (const node of stream.nodes) node.disconnect();
		if (resolveFinished) stream.finishResolve?.();
	}

	#maybeFinishPcmStream(stream: ActivePcmStream): void {
		if (this.#activePcmStream !== stream || !stream.doneRequested || stream.pendingSources > 0) return;
		this.#clearActivePcmStream(true);
		this.#deps.onSpeakingChange(false);
		this.#deps.setMicInputBlockedUntil(Date.now() + 500);
		this.#deps.log(`PCM stream finished (${stream.chunks} chunks, ${stream.underruns} underruns)`);
	}

	#interruptTtsOnly(resolvePcmFinished = true): void {
		this.#ttsGeneration++;
		this.#clearActivePcmStream(resolvePcmFinished);
	}

	cancelSpeech(reason: string): void {
		const was = this.speaking;
		this.#interruptTtsOnly();
		this.#deps.onSpeakingChange(false);
		this.#deps.setMicInputBlockedUntil(Date.now() + 500);
		if (was) this.#deps.log(`TTS cancelled: ${reason}`);
	}

	cancelSpeechForBargeIn(): void {
		this.#interruptTtsOnly(false);
		this.#deps.onSpeakingChange(false);
		this.#deps.setMicInputBlockedUntil(0);
		this.#deps.log("TTS cancelled: barge-in");
	}

	startPcmStream(sampleRate: number): void {
		this.#interruptTtsOnly();
		const context = this.context();
		void context.resume();
		const highpass = context.createBiquadFilter();
		highpass.type = "highpass";
		highpass.frequency.value = 150;
		const lowpass = context.createBiquadFilter();
		lowpass.type = "lowpass";
		lowpass.frequency.value = 7200;
		const presence = context.createBiquadFilter();
		presence.type = "peaking";
		presence.frequency.value = 2600;
		presence.Q.value = 0.9;
		presence.gain.value = 3.5;
		const compressor = context.createDynamicsCompressor();
		compressor.threshold.value = -24;
		compressor.knee.value = 18;
		compressor.ratio.value = 3;
		compressor.attack.value = 0.006;
		compressor.release.value = 0.12;
		const output = context.createGain();
		output.gain.value = 0.98;
		highpass.connect(lowpass);
		lowpass.connect(presence);
		presence.connect(compressor);
		compressor.connect(output);
		output.connect(context.destination);
		if (this.#reference) output.connect(this.#reference);
		this.#activePcmStream = {
			generation: ++this.#ttsGeneration,
			sampleRate,
			nextPlayTime: undefined,
			pendingSources: 0,
			doneRequested: false,
			finishResolve: undefined,
			nodes: [highpass, lowpass, presence, compressor, output],
			lastChunkWallTime: undefined,
			underruns: 0,
			chunks: 0,
			afterFiller: false,
			watchdog: undefined,
		};
		this.#deps.onSpeakingChange(true);
		this.#deps.setMicInputBlockedUntil(0);
		this.#deps.log(
			`PCM stream started sampleRate=${sampleRate} prebufferMs=${pcmInitialPrebufferSeconds * 1000} context ${context.state} ${context.sampleRate} Hz`,
		);
	}

	/**
	 * Plays an instant pre-cached AudioBuffer reaction (< 10 ms start) on the exact same voice chain
	 * and barge-in reference bus as live TTS. Leaves `nextPlayTime` cleanly positioned right after the
	 * filler (+40 ms natural breath) so incoming live LLM audio chains seamlessly with zero overlap.
	 */
	playInstantFiller(audioBuffer: AudioBuffer): void {
		if (!this.#activePcmStream) this.startPcmStream(audioBuffer.sampleRate);
		const stream = this.#activePcmStream;
		const audioContext = this.#audioContext;
		if (!stream || !audioContext) return;
		stream.doneRequested = false;
		stream.afterFiller = true;
		stream.chunks++;
		const startAt = Math.max(audioContext.currentTime + 0.01, stream.nextPlayTime ?? audioContext.currentTime + 0.01);
		const source = audioContext.createBufferSource();
		source.buffer = audioBuffer;
		source.connect(stream.nodes[0] ?? audioContext.destination);
		stream.pendingSources++;
		source.onended = () => {
			source.disconnect();
			stream.pendingSources--;
			this.#maybeFinishPcmStream(stream);
		};
		source.start(startAt);
		// Natural 40 ms breath pause before live LLM TTS chains seamlessly onto the tail.
		stream.nextPlayTime = startAt + audioBuffer.duration + 0.04;
		this.#armWatchdog(stream, audioContext);
		this.#deps.log(`Instant filler started durationMs=${Math.round(audioBuffer.duration * 1000)}`);
	}

	/** PCM16LE mono; `sampleRate` defaults to the stream's (a later sentence may come from another engine). */
	pushPcmAudio(pcm: Uint8Array, sampleRate?: number): void {
		const stream = this.#activePcmStream;
		const audioContext = this.#audioContext;
		if (!stream || !audioContext || pcm.byteLength < 2) return;
		const view = new DataView(pcm.buffer, pcm.byteOffset, pcm.byteLength);
		const sampleCount = Math.floor(pcm.byteLength / 2);
		const audioBuffer = audioContext.createBuffer(1, sampleCount, sampleRate ?? stream.sampleRate);
		const channel = audioBuffer.getChannelData(0);
		for (let index = 0; index < sampleCount; index++) channel[index] = view.getInt16(index * 2, true) / 32768;
		this.pushAudioBuffer(audioBuffer, pcm.byteLength);
	}

	/** Schedules decoded audio chunks on the active PCM stream (shared by `pushPcmAudio`). */
	pushAudioBuffer(audioBuffer: AudioBuffer, bytes = audioBuffer.length * 2): void {
		const stream = this.#activePcmStream;
		const audioContext = this.#audioContext;
		if (!stream || !audioContext) return;
		// More audio after the end was asked for: the stream goes on (the next sentence arrived in time).
		stream.doneRequested = false;
		const wasAfterFiller = stream.afterFiller;
		stream.afterFiller = false;
		const now = performance.now();
		stream.chunks++;
		const arrivalGapMs = stream.lastChunkWallTime === undefined ? 0 : now - stream.lastChunkWallTime;
		stream.lastChunkWallTime = now;
		if (stream.nextPlayTime === undefined)
			stream.nextPlayTime = audioContext.currentTime + pcmInitialPrebufferSeconds;
		const queuedMs = (stream.nextPlayTime - audioContext.currentTime) * 1000;
		if (stream.chunks === 1 || queuedMs < 50 || arrivalGapMs > 250) {
			this.#deps.log(
				`PCM chunk #${stream.chunks} bytes=${bytes} durationMs=${(audioBuffer.duration * 1000).toFixed(1)} queuedMs=${queuedMs.toFixed(1)} arrivalGapMs=${arrivalGapMs.toFixed(1)} pending=${stream.pendingSources}`,
			);
		}
		const source = audioContext.createBufferSource();
		source.buffer = audioBuffer;
		source.connect(stream.nodes[0] ?? audioContext.destination);
		stream.pendingSources++;
		source.onended = () => {
			source.disconnect();
			stream.pendingSources--;
			this.#maybeFinishPcmStream(stream);
		};
		const underrunMs = (audioContext.currentTime + pcmScheduleLeadSeconds - stream.nextPlayTime) * 1000;
		let startAt = stream.nextPlayTime;
		if (underrunMs > 0) {
			// If an instant filler finished before live LLM token #1 arrived, start cleanly with minimal
			// initial prebuffer; real mid-stream underruns always trigger adaptive rebuffering.
			if (wasAfterFiller && stream.pendingSources <= 1) {
				startAt = audioContext.currentTime + pcmInitialPrebufferSeconds;
			} else {
				stream.underruns++;
				const rebuffer = Math.min(
					pcmRebufferMaxSeconds,
					pcmRebufferSeconds + (stream.underruns - 1) * pcmRebufferStepSeconds,
				);
				startAt = audioContext.currentTime + rebuffer;
				this.#deps.log(
					`PCM underrun #${stream.underruns}: lateByMs=${underrunMs.toFixed(1)} chunk=${stream.chunks} arrivalGapMs=${arrivalGapMs.toFixed(1)} rebufferMs=${Math.round(rebuffer * 1000)}`,
				);
			}
		}
		source.start(startAt);
		stream.nextPlayTime = startAt + audioBuffer.duration;
		this.#armWatchdog(stream, audioContext);
	}

	async finishPcmStream(): Promise<void> {
		const stream = this.#activePcmStream;
		if (!stream) return;
		stream.doneRequested = true;
		if (stream.pendingSources === 0) {
			this.#maybeFinishPcmStream(stream);
			return;
		}
		await new Promise<void>((resolve) => {
			stream.finishResolve = resolve;
		});
	}

	/** A person's microphone audio from the room (PCM16LE mono at `sampleRate`), played on that person's schedule. */
	pushHumanAudio(participant: string, pcm: Uint8Array, sampleRate: number): void {
		if (pcm.byteLength < 2) return;
		const context = this.context();
		void context.resume();
		if (!this.#humans) {
			const bus = context.createGain();
			bus.connect(context.destination);
			if (this.#reference) bus.connect(this.#reference);
			this.#humans = { bus, next: new Map(), delay: new Map() };
		}
		const { bus, next, delay } = this.#humans;
		const view = new DataView(pcm.buffer, pcm.byteOffset, pcm.byteLength);
		const count = Math.floor(pcm.byteLength / 2);
		const buffer = context.createBuffer(1, count, sampleRate);
		const channel = buffer.getChannelData(0);
		for (let index = 0; index < count; index++) channel[index] = view.getInt16(index * 2, true) / 32768;
		const source = context.createBufferSource();
		source.buffer = buffer;
		source.connect(bus);
		source.onended = () => source.disconnect();
		// Behind (a gap, or the first chunk): start again a little ahead, so the next chunks join without gaps. A gap
		// while the person talks on (an underrun, not a pause) makes the buffer larger for the rest of the room.
		let startAt = next.get(participant);
		if (startAt === undefined || startAt < context.currentTime + pcmScheduleLeadSeconds) {
			const late = startAt === undefined ? 0 : context.currentTime - startAt;
			let ahead = delay.get(participant) ?? humanPrebufferSeconds;
			if (late > 0 && late < 1 && ahead < humanPrebufferMaxSeconds) {
				ahead = Math.min(humanPrebufferMaxSeconds, ahead + humanPrebufferStepSeconds);
				this.#deps.log(`voice ${participant}: underrun, delay now ${Math.round(ahead * 1000)} ms`);
			}
			delay.set(participant, ahead);
			startAt = context.currentTime + ahead;
		}
		source.start(startAt);
		next.set(participant, startAt + buffer.duration);
	}

	/** Ends everything and closes the context (voice mode off). */
	close(): void {
		this.#interruptTtsOnly();
		this.#reference = undefined;
		this.#humans = undefined;
		if (this.#audioContext) this.#audioContext.onstatechange = null;
		void this.#audioContext?.close().catch(() => {});
		this.#audioContext = undefined;
	}

	/** Ends the stream when its scheduled audio should long have played out (re-armed by every chunk). */
	#armWatchdog(stream: ActivePcmStream, context: AudioContext): void {
		clearTimeout(stream.watchdog);
		const remainingMs = Math.max(0, ((stream.nextPlayTime ?? context.currentTime) - context.currentTime) * 1000);
		stream.watchdog = setTimeout(() => {
			if (this.#activePcmStream !== stream || stream.pendingSources === 0) return;
			this.#deps.log(
				`PCM stream watchdog: ${stream.pendingSources} chunks never ended, context ${context.state} at ${context.currentTime.toFixed(2)} s`,
			);
			this.#clearActivePcmStream(true);
			this.#deps.onSpeakingChange(false);
			this.#deps.setMicInputBlockedUntil(Date.now() + 500);
			if (context.state !== "running") this.#deps.onStalled(context);
		}, remainingMs + WATCHDOG_SLACK_MS);
	}
}
