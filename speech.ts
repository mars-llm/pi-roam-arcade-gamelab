// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Marsmensch <928334+Marsmensch@users.noreply.github.com>
// Optional speech service resolution on the server: finds the nearest SpeechKind at or above a lab,
// lends its Secrets token for one call, and returns `undefined` cleanly when unconfigured (zero-sidecar default).

import { type Ctx, idOf, ThingsList, type WorkspaceId } from "@earendil-works/pi-roam/v1";
import { Secrets, withSecret } from "@earendil-works/pi-roam/v1/server/secrets";
import { SpeechKind, type Voices } from "./contract.ts";
import { fetchBoundedJson, resolveSafeOutboundUrl } from "./server/http-utils.ts";
import { ArcadeStore } from "./store.ts";

const MAX_VOICES_JSON_BYTES = 512 * 1024;

export type SpeechRow = { readonly speech: string; readonly url: string; readonly token: string };

/** Nearest *configured* speech service at or above `workspace` (walks nearest -> farthest, skipping unconfigured local placeholders). */
export async function speechAt(workspace: WorkspaceId, ctx: Ctx): Promise<SpeechRow | undefined> {
	const things = await ctx.get(ThingsList, { workspace, kind: SpeechKind.name, from: "" });
	const listed = await things.list.watch(ctx);
	let visible: readonly (typeof listed.value.rows)[number][];
	try {
		visible = listed.value.rows.filter((row) => !row.hidden);
	} finally {
		await listed.stop();
	}
	const store = await ctx.get(ArcadeStore, {});
	for (let i = visible.length - 1; i >= 0; i--) {
		const speech = idOf(SpeechKind, visible[i]!);
		if (speech === undefined) continue;
		const row = (await store.speeches.one.page({ speech }, 1, ctx)).items[0];
		if (row !== undefined && row.url !== "" && row.token !== "") return row;
	}
	return undefined;
}

/** Runs `use` with the speech service's secret token, cleared after use. */
export async function withToken<T>(speech: SpeechRow, ctx: Ctx, use: (token: string) => Promise<T>): Promise<T> {
	const secrets = await ctx.get(Secrets, {});
	return withSecret(
		secrets,
		{ thing: speech.speech as never, token: speech.token },
		(value) => use(new TextDecoder().decode(value)),
		ctx,
	);
}

/** Fetches available voices (`GET /voices`) from the configured speech service; `null` when unreachable. */
export async function fetchVoices(speech: SpeechRow, ctx: Ctx): Promise<Voices | null> {
	const safeUrl = await resolveSafeOutboundUrl(speech.url);
	if (!safeUrl || speech.token === "") return null;
	try {
		const answer = await withToken(speech, ctx, (token) =>
			fetchBoundedJson<unknown>(
				`${safeUrl}/voices`,
				{
					headers: { Authorization: `Bearer ${token}` },
					redirect: "error",
					signal: AbortSignal.timeout(10_000),
				},
				MAX_VOICES_JSON_BYTES,
			),
		);
		return voicesOf(answer);
	} catch {
		return null;
	}
}

function voicesOf(answer: unknown): Voices | null {
	const value = answer as {
		engines?: {
			id?: unknown;
			name?: unknown;
			voices?: { id?: unknown; name?: unknown }[];
			languages?: { id?: unknown; name?: unknown }[];
		}[];
		default?: { engine?: unknown; voice?: unknown };
	};
	if (!Array.isArray(value?.engines) || typeof value.default?.engine !== "string") return null;
	const text = (x: unknown) => (typeof x === "string" ? x : "");
	return {
		engines: value.engines.map((engine) => ({
			id: text(engine.id),
			name: text(engine.name),
			voices: (engine.voices ?? []).map((v) => ({ id: text(v.id), name: text(v.name) })),
			languages: (engine.languages ?? []).map((l) => ({ id: text(l.id), name: text(l.name) })),
		})),
		default: { engine: text(value.default.engine), voice: text(value.default.voice) },
	};
}
