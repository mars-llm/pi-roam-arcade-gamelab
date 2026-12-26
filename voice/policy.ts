// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Marsmensch <928334+Marsmensch@users.noreply.github.com>
// Pure voice capture policy helpers for barge-in gating and headphone echo-cancellation selection.

import type { BargeInPhase } from "./barge-in.ts";

export type AudioOutput = {
	readonly kind: string;
	readonly deviceId: string;
	readonly label: string;
};

const HEADPHONE_LABEL_RE = /\b(head ?phones?|ear ?phones?|headset|ear ?buds?|airpods|in-ear|kopfh[oö]rer)\b/i;

/** Maps live voice playback/capture state to the acoustic barge-in detector phase. */
export function bargeInPhase(input: { readonly hearing: boolean; readonly playing: boolean }): BargeInPhase {
	if (input.hearing) return "hearing";
	return input.playing ? "speaking" : "listening";
}

/**
 * Enables browser echo cancellation for speakers and unknown outputs; disables it when the active output
 * device is worn headphones so browser AEC cannot attenuate the child's voice during playback.
 */
export function echoCancellationFor(devices: readonly AudioOutput[]): boolean {
	const outputs = devices.filter((d) => d.kind === "audiooutput");
	const active = outputs.find((d) => d.deviceId === "default") ?? outputs[0];
	if (!active) return true;
	return !HEADPHONE_LABEL_RE.test(active.label);
}
