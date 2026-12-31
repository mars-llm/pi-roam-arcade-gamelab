// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Marsmensch <928334+Marsmensch@users.noreply.github.com>
// Wire protocol definitions and binary frame parser for the optional sts-server `/room` bridge.

export const AGENT_AUDIO = 1;
export const HUMAN_AUDIO = 2;
export const HUMAN_RATE = 16000;

export type RoomMember = {
	readonly id: string;
	readonly name: string;
	readonly role: "owner" | "guest";
	readonly connections: number;
};

export type RoomCommand =
	| { readonly type: "reset" }
	| { readonly type: "vad"; readonly silence: number }
	| {
			readonly type: "config";
			readonly engine?: string;
			readonly voice?: string;
			readonly speed?: number;
			readonly language?: string;
			readonly sttEngine?: string;
			readonly ttsSteps?: number;
	  }
	| { readonly type: "speak"; readonly id: string; readonly text: string }
	| { readonly type: "cancel"; readonly id?: string };

export type RoomEvent =
	| {
			readonly type: "welcome";
			readonly room: string;
			readonly you: RoomMember & { readonly connectionId: string };
			readonly members: readonly RoomMember[];
			readonly tts: {
				readonly engine: string;
				readonly voice: string;
				readonly speed: number | null;
				readonly language?: string;
			};
			readonly current: {
				readonly id: string;
				readonly engine: string;
				readonly voice: string;
				readonly sampleRate: number;
			} | null;
			readonly micSampleRate: number;
	  }
	| { readonly type: "member_joined" | "member_updated" | "member_left"; readonly member: RoomMember }
	| {
			readonly type: "config";
			readonly engine: string;
			readonly voice: string;
			readonly speed: number | null;
			readonly language?: string;
	  }
	| { readonly type: "speak_ack"; readonly id: string; readonly duplicate: boolean }
	| { readonly type: "vad"; readonly silence: number }
	| {
			readonly type: "tts_start";
			readonly id: string;
			readonly engine: string;
			readonly voice: string;
			readonly sampleRate: number;
			readonly language?: string;
	  }
	| { readonly type: "tts_done"; readonly id: string; readonly cancelled: boolean }
	| { readonly type: "tts_error"; readonly id: string; readonly code: string; readonly message: string }
	| { readonly type: "talking"; readonly participant: string; readonly on: boolean }
	| { readonly type: "speech_start" }
	| { readonly type: "speech_end" }
	| { readonly type: "interim"; readonly text: string; readonly ms: number }
	| { readonly type: "final"; readonly text: string; readonly ms: number }
	| { readonly type: "error"; readonly code: string; readonly message: string; readonly id?: string };

export type DecodedAudioFrame = {
	readonly kind: number;
	readonly id: string;
	readonly pcm: Uint8Array;
};

/**
 * Decodes a binary `/room` audio frame:
 * byte 0 = stream kind (`AGENT_AUDIO` or `HUMAN_AUDIO`),
 * byte 1 = ASCII ID length `n`,
 * bytes 2..2+n-1 = ASCII ID,
 * optional 1-byte padding to align the PCM16LE payload on an even byte offset.
 */
export function parseRoomFrame(raw: Uint8Array): DecodedAudioFrame | undefined {
	if (raw.byteLength < 2) return undefined;
	const kind = raw[0]!;
	const idLen = raw[1]!;
	const headerEnd = 2 + idLen;
	const pcmOffset = headerEnd + (headerEnd & 1);
	if (raw.byteLength < pcmOffset) return undefined;
	const chars = new Array<string>(idLen);
	for (let i = 0; i < idLen; i++) chars[i] = String.fromCharCode(raw[2 + i]!);
	return {
		kind,
		id: chars.join(""),
		pcm: raw.subarray(pcmOffset),
	};
}
