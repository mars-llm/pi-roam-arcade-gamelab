// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Marsmensch <928334+Marsmensch@users.noreply.github.com>
// Voice sample & allowlisted instant reaction phrase routes on the server.
// Hardened: validates RobotId/SpeechId with `checkValue`, reads voice settings directly from LabSettings on
// `instantPhrase` (prevents query-param cache-busting DoS), and sends `Vary: Authorization`.

import {
	BACKGROUND_CONTEXT,
	type Ctx,
	checkValue,
	contribute,
	type FacetHost,
	type PiRoamPrincipal,
	WorkspaceId,
	withTicks,
} from "@earendil-works/pi-roam/v1";
import { Http, type HttpRequest, type HttpResponse, ServerRuntime } from "@earendil-works/pi-roam/v1/server";
import { RobotId, RobotKind, SAMPLE_PATH, SpeechId, SpeechKind } from "./contract.ts";
import { arcadePlugin } from "./plugin.ts";
import { activeStudioSettings } from "./server/external-assets.ts";
import { safeOutboundRequest } from "./server/http-utils.ts";
import { type SpeechRow, speechAt, withToken } from "./speech.ts";
import { ArcadeStore } from "./store.ts";
import { INSTANT_PHRASE_BY_ID } from "./voice/instant-phrases.ts";
import { normalizeForTts } from "./voice/speech-text.ts";

const SAMPLES: Readonly<Record<string, string>> = {
	de: "Hallo! Ich bin dein Roboter. Was für ein Spiel sollen wir heute bauen?",
	en: "Hi! I am your robot. What kind of game should we make today?",
	es: "¡Hola! Soy tu robot. ¿Qué juego vamos a hacer hoy?",
	ja: "こんにちは！きみのロボットだよ。今日はどんなゲームを作ろうか？",
	fr: "Salut ! Je suis ton robot. Quel jeu veux-tu créer aujourd'hui ?",
	it: "Ciao! Sono il tuo robot. Che gioco vogliamo creare oggi?",
};

const MAX_CACHE = 128;
const MAX_SAMPLE_BYTES = 2 * 1024 * 1024;
const MAX_CACHE_BYTES = 32 * 1024 * 1024;
const AUDIO_MIME_RE = /^audio\/(?:wav|x-wav|mpeg|mp3|ogg|opus|webm|flac|aac)(?:\s*;[^,\r\n]*)?$/i;

function audioResponse(bytes: Uint8Array, mime: string, cacheControl = "private, max-age=86400"): HttpResponse {
	return {
		kind: "bytes",
		mime,
		size: bytes.byteLength,
		inline: true,
		read: async (offset, length) => bytes.slice(offset, offset + length),
		headers: {
			"Cache-Control": cacheControl,
			"Content-Security-Policy": "default-src 'none'; sandbox",
			"X-Content-Type-Options": "nosniff",
			Vary: "Authorization",
		},
	};
}

type CacheEntry = { readonly bytes: Uint8Array; readonly mime: string };
type InflightMap = Map<string, Promise<CacheEntry | number>>;
type RuntimeHandle = { readonly value: ServerRuntime };

export function serveSamples(host: FacetHost<PiRoamPrincipal>): void {
	const previewCache = new Map<string, CacheEntry>();
	const phraseCache = new Map<string, CacheEntry>();
	const inflightSyntheses: InflightMap = new Map();
	contribute(host, arcadePlugin.id("sample"), (self) => {
		const runtime = self.registry(ServerRuntime);
		self.contribute(Http, {
			routes: {
				[`GET ${SAMPLE_PATH}/:workspace/:kind/:thing`]: {
					handler: (request, ctx) => sample(request, ctx, previewCache, inflightSyntheses, runtime),
				},
				[`GET ${SAMPLE_PATH}/phrase/:workspace/:thing/:phraseId`]: {
					handler: (request, ctx) => instantPhrase(request, ctx, phraseCache, inflightSyntheses, runtime),
				},
			},
		});
	});
}

async function sample(
	request: HttpRequest,
	ctx: Ctx,
	cache: Map<string, CacheEntry>,
	inflightSyntheses: InflightMap,
	runtime: RuntimeHandle,
): Promise<HttpResponse> {
	const { workspace, kind, thing } = request.params;
	if (checkValue(WorkspaceId, workspace) !== undefined || (kind !== "robot" && kind !== "speech")) {
		return { kind: "error", status: 400 };
	}
	if (kind === "robot" && checkValue(RobotId, thing) !== undefined) return { kind: "error", status: 400 };
	if (kind === "speech" && checkValue(SpeechId, thing) !== undefined) return { kind: "error", status: 400 };

	const engine = request.query.get("engine") ?? "";
	const voice = request.query.get("voice") ?? "";
	const speed = Number(request.query.get("speed") ?? "1");
	const language = request.query.get("language") ?? "en";
	if (
		engine === "" ||
		voice === "" ||
		engine.length > 64 ||
		voice.length > 80 ||
		language.length > 32 ||
		!Number.isFinite(speed) ||
		speed < 0.5 ||
		speed > 2
	) {
		return { kind: "error", status: 400 };
	}
	if (!(await allowed(workspace as WorkspaceId, kind, thing!, ctx))) return { kind: "error", status: 403 };

	let speech: SpeechRow | undefined;
	if (kind === "speech") {
		try {
			const store = await ctx.get(ArcadeStore, {});
			const row = (await store.speeches.one.page({ speech: thing as SpeechId }, 1, ctx)).items[0];
			if (row !== undefined && row.url !== "" && row.token !== "") speech = row;
		} catch {
			return { kind: "error", status: 503 };
		}
	} else {
		speech = await speechAt(workspace as WorkspaceId, ctx);
	}
	if (speech === undefined) return { kind: "error", status: 503 };
	const text = SAMPLES[language.toLowerCase().slice(0, 2)] ?? SAMPLES.en!;
	return synthesizeCached(
		speech,
		{ engine, voice, speed: Math.round(speed * 20) / 20, language, text },
		cache,
		inflightSyntheses,
		runtime,
	);
}

async function instantPhrase(
	request: HttpRequest,
	ctx: Ctx,
	cache: Map<string, CacheEntry>,
	inflightSyntheses: InflightMap,
	runtime: RuntimeHandle,
): Promise<HttpResponse> {
	const { workspace, thing, phraseId } = request.params;
	if (checkValue(WorkspaceId, workspace) !== undefined || checkValue(RobotId, thing) !== undefined || !phraseId) {
		return { kind: "error", status: 400 };
	}
	const phrase = INSTANT_PHRASE_BY_ID.get(phraseId);
	if (phrase === undefined) return { kind: "error", status: 404 };

	let ref: Awaited<ReturnType<typeof ctx.get<typeof RobotKind.contract>>>;
	try {
		ref = await ctx.get(RobotKind.contract, { workspace: workspace as WorkspaceId, thing: thing as RobotId });
	} catch {
		return { kind: "error", status: 403 };
	}
	if (withTicks(ref, "play") === undefined) return { kind: "error", status: 403 };

	const speech = await speechAt(workspace as WorkspaceId, ctx);
	if (speech === undefined) return { kind: "error", status: 503 };

	// Read voice settings directly from LabSettings (ignores untrusted query overrides to prevent cache-busting DoS!).
	let rRow: { readonly settings: import("./contract.ts").LabSettings } | undefined;
	let studioSettings: import("./contract.ts").PipelineSettings;
	try {
		const store = await ctx.get(ArcadeStore, {});
		rRow = (await store.robots.one.page({ robot: thing as RobotId }, 1, ctx)).items[0];
		studioSettings = (await activeStudioSettings(ctx)).settings;
	} catch {
		return { kind: "error", status: 503 };
	}
	const v = rRow?.settings.voice;
	const language = phrase.language;
	const spokenText = normalizeForTts(phrase.text, {
		language,
		robotName: rRow?.settings.robot,
		spokenRobotName: rRow?.settings.spokenRobotName,
		dictionary: studioSettings.ttsDictionary,
	});
	return synthesizeCached(
		speech,
		{
			engine: v?.engine ?? "",
			voice: v?.voice ?? "",
			speed: Math.round((v?.speed ?? 1) * 20) / 20,
			language,
			text: spokenText,
		},
		cache,
		inflightSyntheses,
		runtime,
		"private, no-cache",
	);
}

async function synthesizeCached(
	speech: SpeechRow,
	params: {
		readonly engine: string;
		readonly voice: string;
		readonly speed: number;
		readonly language: string;
		readonly text: string;
	},
	cache: Map<string, CacheEntry>,
	inflightSyntheses: InflightMap,
	runtime: RuntimeHandle,
	cacheControl = "private, max-age=86400",
): Promise<HttpResponse> {
	const key = `${speech.url}\0${params.engine}\0${params.voice}\0${params.speed}\0${params.language}\0${params.text}`;
	const hit = cache.get(key);
	if (hit !== undefined) {
		cache.delete(key);
		cache.set(key, hit);
		return audioResponse(hit.bytes, hit.mime, cacheControl);
	}

	let pending = inflightSyntheses.get(key);
	if (pending === undefined) {
		pending = (async () => {
			const body: Record<string, unknown> = { text: params.text, speed: params.speed, language: params.language };
			if (params.engine !== "") body.engine = params.engine;
			if (params.voice !== "") body.voice = params.voice;
			let reply: Awaited<ReturnType<typeof safeOutboundRequest>>;
			try {
				// Run shared outbound synthesis on an independent background root context so one caller aborting
				// mid-flight never cancels the shared synthesis for coalesced callers.
				reply = await runtime.value.host.root(
					(root) =>
						withToken(speech, root, (token) =>
							safeOutboundRequest(`${speech.url}/speak`, {
								method: "POST",
								headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
								body: JSON.stringify(body),
								timeoutMs: 20_000,
								maxBytes: MAX_SAMPLE_BYTES,
							}),
						),
					BACKGROUND_CONTEXT,
				);
			} catch {
				return 503;
			}
			if (reply === null || !reply.ok) return 502;
			const rawMime = (reply.contentType || "audio/wav").trim();
			if (!AUDIO_MIME_RE.test(rawMime)) return 502;
			const bytes = new Uint8Array(reply.body.buffer, reply.body.byteOffset, reply.body.byteLength);
			const mime = rawMime.split(";")[0]!.trim().toLowerCase();
			let totalBytes = bytes.byteLength;
			for (const entry of cache.values()) totalBytes += entry.bytes.byteLength;
			while (cache.size >= MAX_CACHE || totalBytes > MAX_CACHE_BYTES) {
				const oldest = cache.keys().next().value;
				if (oldest === undefined) break;
				const oldEntry = cache.get(oldest);
				if (oldEntry) totalBytes -= oldEntry.bytes.byteLength;
				cache.delete(oldest);
			}
			const entry = { bytes, mime };
			cache.set(key, entry);
			return entry;
		})().finally(() => {
			if (inflightSyntheses.get(key) === pending) inflightSyntheses.delete(key);
		});
		inflightSyntheses.set(key, pending);
	}

	const outcome = await pending;
	if (typeof outcome === "number") return { kind: "error", status: outcome };
	return audioResponse(outcome.bytes, outcome.mime, cacheControl);
}

async function allowed(workspace: WorkspaceId, kind: "robot" | "speech", thing: string, ctx: Ctx): Promise<boolean> {
	if ((ctx.principal as PiRoamPrincipal | undefined)?.kind !== "person") return false;
	try {
		if (kind === "robot") {
			return (
				withTicks(await ctx.get(RobotKind.contract, { workspace, thing: thing as RobotId }), "configure") !==
				undefined
			);
		}
		return (
			withTicks(await ctx.get(SpeechKind.contract, { workspace, thing: thing as SpeechId }), "manage") !== undefined
		);
	} catch {
		return false;
	}
}
