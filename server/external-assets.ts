// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Marsmensch <928334+Marsmensch@users.noreply.github.com>
// Optional external asset catalog helpers & active Studio settings resolution for Arcade GameLab.
// Zero-sidecar default: when `sidecars.assetApiUrl` is blank, all external asset calls short-circuit cleanly.

import { type Ctx, invalid } from "@earendil-works/pi-roam/v1";
import { OneThing } from "@earendil-works/pi-roam/v1/server";
import { safeLocalAssetRel, validateOutboundServiceUrl } from "../audit.ts";
import {
	type AssetItem,
	type AssetPack,
	DEFAULT_SOURCES,
	defaultStudioSettings,
	type LabSettings,
	type PipelineSettings,
	type StudioId,
	StudioKind,
} from "../contract.ts";
import { ArcadeStore } from "../store.ts";
import { fetchBoundedJson, resolveSafeOutboundUrl, SAFE_EXTERNAL_ASSET_RE, safeOutboundRequest } from "./http-utils.ts";

export const MAX_EXTERNAL_REFS = 100;
const MAX_PNG_DIM_CACHE = 2000;
const PNG_DIM_TTL_MS = 5 * 60_000;
const MAX_HEAD_OK_CACHE = 2000;
const HEAD_OK_TTL_MS = 5 * 60_000;
const MAX_CATALOG_JSON_BYTES = 1024 * 1024;
const MAX_SEARCH_ITEMS = 60;
const PROBE_CONCURRENCY = 8;
const PNG_DIM_CACHE = new Map<string, { readonly label: string; readonly expiresAt: number }>();
const HEAD_OK_CACHE = new Map<string, number>();

export const FALLBACK_ROBOT_SETTINGS: LabSettings = {
	robot: "Robo",
	child: "",
	age: 0,
	language: "en",
	spokenRobotName: "",
	theme: "auto",
	voice: null,
	listenPauseSec: 1.25,
	dailyNewGamesLimit: null,
	sources: [...DEFAULT_SOURCES],
};

export const FALLBACK_STUDIO_SETTINGS: PipelineSettings = defaultStudioSettings();

/** Validates external asset catalog URLs (optional sidecar — returns empty base when unconfigured/invalid). */
export function externalAssetRootFromApi(assetApiUrl: string): string {
	const safe = validateOutboundServiceUrl(assetApiUrl);
	if (!safe) return "";
	return safe.endsWith("/api") ? safe.slice(0, -4) : safe;
}

/** Resolves the seeded Studio's settings (falls back cleanly if not yet seeded). */
export async function activeStudioSettings(
	ctx: Ctx,
): Promise<{ readonly studioId: StudioId | null; readonly settings: PipelineSettings }> {
	try {
		const seeded = await ctx.get(OneThing, { kind: StudioKind.name });
		const studioId = seeded.thing.value as StudioId | "";
		if (!studioId) return { studioId: null, settings: FALLBACK_STUDIO_SETTINGS };
		const store = await ctx.get(ArcadeStore, {});
		const row = (await store.studios.one.page({ studio: studioId }, 1, ctx)).items[0];
		return { studioId, settings: row?.settings ?? FALLBACK_STUDIO_SETTINGS };
	} catch {
		return { studioId: null, settings: FALLBACK_STUDIO_SETTINGS };
	}
}

/** Reads the 24-byte PNG IHDR header (bounded + TTL-cached per pre-validated `safeRoot`) and formats dimensions + layout hint. */
async function probePngDimensions(safeRoot: string, relUrl: string): Promise<string | undefined> {
	if (!safeRoot) return undefined;
	const stripped = relUrl.replace(/^https?:\/\/[^/]+/i, "").replace(/^\/?(?:assets\/)?/, "");
	const rel = safeLocalAssetRel(stripped);
	if (!rel || !rel.toLowerCase().endsWith(".png")) return undefined;
	const cacheKey = `${safeRoot}\0${rel}`;
	const now = Date.now();
	const hit = PNG_DIM_CACHE.get(cacheKey);
	if (hit !== undefined) {
		if (hit.expiresAt > now) return hit.label;
		PNG_DIM_CACHE.delete(cacheKey);
	}
	try {
		const res = await safeOutboundRequest(`${safeRoot}/${encodeURI(rel)}`, {
			headers: { Range: "bytes=0-31" },
			timeoutMs: 2500,
			maxBytes: 32,
			prefixOnly: true,
		});
		if (!res || !res.ok) return undefined;
		const buf = res.body;
		if (
			buf.length < 24 ||
			buf[0] !== 0x89 ||
			buf[1] !== 0x50 ||
			buf[2] !== 0x4e ||
			buf[3] !== 0x47 ||
			buf[4] !== 0x0d ||
			buf[5] !== 0x0a ||
			buf[6] !== 0x1a ||
			buf[7] !== 0x0a ||
			buf[12] !== 0x49 ||
			buf[13] !== 0x48 ||
			buf[14] !== 0x44 ||
			buf[15] !== 0x52
		) {
			return undefined;
		}
		const w = buf.readUInt32BE(16);
		const h = buf.readUInt32BE(20);
		if (w <= 0 || h <= 0 || w > 16384 || h > 16384) return undefined;
		let label = `${w}x${h}`;
		const baseName = rel.slice(rel.lastIndexOf("/") + 1).toLowerCase();
		if (/ninja-adventure\/content\/character\/[^/]+\/sprite\.png$/i.test(rel) && w === 64 && h === 112) {
			label = "64x112 (4 cols x 7 rows of 16x16; col=dir[down,up,left,right], row=walk 0..3)";
		} else if (/-sheet-4x4\.png$/i.test(rel) && w >= 256 && h >= 256 && Math.abs(w - h) <= 16) {
			const fw = Math.floor(w / 4);
			const fh = Math.floor(h / 4);
			label = `${w}x${h} (4x4 actor sheet, ${fw}x${fh}/frame: row0=idle[0..3], row1=run[0..3], row2=jump[0..3], row3=attack[0..3] — use GameKit.createActor/drawActor)`;
		} else if (w > h && w % h === 0 && w / h >= 2 && w / h <= 16) {
			const frames = w / h;
			// Do not mislabel `bg-*` or 2:1 full-canvas backgrounds (`h >= 256 && frames === 2`) as horizontal strips.
			if (!baseName.startsWith("bg-") && !(h >= 256 && frames === 2)) {
				label = `${w}x${h} (${frames}-frame horizontal strip, ${h}x${h}/frame — slice fw=Math.floor(img.naturalWidth/${frames}))`;
			}
		}
		if (PNG_DIM_CACHE.size >= MAX_PNG_DIM_CACHE) {
			const first = PNG_DIM_CACHE.keys().next().value;
			if (first !== undefined) PNG_DIM_CACHE.delete(first);
		}
		PNG_DIM_CACHE.set(cacheKey, { label, expiresAt: Date.now() + PNG_DIM_TTL_MS });
		return label;
	} catch {
		return undefined;
	}
}

/** Verifies referenced external asset paths ONLY when an external asset catalog sidecar is configured. */
export async function verifyExternalAssetRefs(html: string, assetApiUrl: string): Promise<void> {
	const rawRoot = externalAssetRootFromApi(assetApiUrl);
	if (!rawRoot) return;
	const root = await resolveSafeOutboundUrl(rawRoot);
	if (!root) return;
	const refs = [...new Set(html.match(SAFE_EXTERNAL_ASSET_RE) ?? [])];
	if (refs.length === 0) return;
	if (refs.length > MAX_EXTERNAL_REFS) {
		throw invalid("args", `Too many external asset references (${refs.length} > ${MAX_EXTERNAL_REFS}).`);
	}
	const missing: string[] = [];
	const concurrency = 8;
	for (let i = 0; i < refs.length; i += concurrency) {
		const batch = refs.slice(i, i + concurrency);
		await Promise.all(
			batch.map(async (rawRel) => {
				const rel = safeLocalAssetRel(rawRel);
				if (rel === null) {
					missing.push(rawRel);
					return;
				}
				const cacheKey = `${root}\0${rel}`;
				const now = Date.now();
				const cachedUntil = HEAD_OK_CACHE.get(cacheKey);
				if (cachedUntil !== undefined && cachedUntil > now) return;
				try {
					const res = await safeOutboundRequest(`${root}/${encodeURI(rel)}`, {
						method: "HEAD",
						timeoutMs: 3000,
						maxBytes: 1024,
					});
					if (!res || !res.ok) {
						HEAD_OK_CACHE.delete(cacheKey);
						missing.push(rel);
					} else {
						if (HEAD_OK_CACHE.size >= MAX_HEAD_OK_CACHE) {
							const first = HEAD_OK_CACHE.keys().next().value;
							if (first !== undefined) HEAD_OK_CACHE.delete(first);
						}
						HEAD_OK_CACHE.set(cacheKey, now + HEAD_OK_TTL_MS);
					}
				} catch {
					HEAD_OK_CACHE.delete(cacheKey);
					missing.push(rel);
				}
			}),
		);
	}
	if (missing.length > 0) {
		throw invalid(
			"args",
			`Asset URL(s) not found on configured asset server: ${missing.slice(0, 6).join(", ")} — use only exact URLs returned by assets/forge-sprite.`,
		);
	}
}

type RawCatalogItem = {
	readonly kind?: unknown;
	readonly pack?: unknown;
	readonly name?: unknown;
	readonly url?: unknown;
	readonly size?: unknown;
	readonly hint?: unknown;
	readonly duration?: unknown;
};

type RawCatalogPack = {
	readonly pack?: unknown;
	readonly kind?: unknown;
	readonly count?: unknown;
	readonly samples?: unknown;
	readonly license?: unknown;
};

function normalizeCatalogUrl(rawUrl: string): string {
	// Convert absolute sidecar asset URLs (`https://host/assets/packs/...` or `/assets/gen/...`) into host-agnostic
	// `/assets/...` so games stay portable and never trigger private-hostname privacy blocks on offline export.
	const m = /^https?:\/\/[^/]+(\/assets\/(?:packs|gen)\/.+)$/i.exec(rawUrl);
	return m ? m[1]! : rawUrl;
}

/** Projects an untrusted sidecar item strictly onto `AssetItem` (strips extra fields like `hint` that fail strict tool schemas). */
export function sanitizeAssetItem(raw: RawCatalogItem, probedDims?: string): AssetItem | null {
	if (typeof raw?.url !== "string" || !raw.url) return null;
	const kind = typeof raw.kind === "string" ? raw.kind : "image";
	const pack = typeof raw.pack === "string" ? raw.pack : "";
	const name = typeof raw.name === "string" ? raw.name : "";
	const url = normalizeCatalogUrl(raw.url);
	const rawSize = typeof raw.size === "string" ? raw.size.trim() : "";
	const rawHint = typeof raw.hint === "string" ? raw.hint.trim() : "";
	const size = probedDims ?? (rawSize || rawHint || undefined);
	const duration = typeof raw.duration === "number" && Number.isFinite(raw.duration) ? raw.duration : undefined;
	return {
		kind,
		pack,
		name,
		url,
		...(size ? { size } : {}),
		...(duration !== undefined ? { duration } : {}),
	};
}

/** Searches an optional external asset catalog sidecar and enriches PNG results with exact pixel dimensions. */
export async function searchExternalAssets(
	assetApiUrl: string,
	args: { query?: string; kind?: string; pack?: string; limit?: number },
): Promise<{ count: number; items: AssetItem[] }> {
	const api = await resolveSafeOutboundUrl(assetApiUrl);
	if (!api) return { count: 0, items: [] };
	try {
		const requestedLimit = Math.trunc(args.limit ?? MAX_SEARCH_ITEMS) || MAX_SEARCH_ITEMS;
		const maxItems = Math.max(1, Math.min(requestedLimit, MAX_SEARCH_ITEMS));
		const params = new URLSearchParams({ q: args.query || "" });
		if (args.kind) params.set("kind", args.kind);
		if (args.pack) params.set("pack", args.pack);
		params.set("limit", String(maxItems));
		const data = await fetchBoundedJson<{ count?: number; items?: RawCatalogItem[] }>(
			`${api}/search?${params}`,
			{ redirect: "error", signal: AbortSignal.timeout(5000), allowQuery: true },
			MAX_CATALOG_JSON_BYTES,
		);
		if (!data) return { count: 0, items: [] };
		const rawItems = (Array.isArray(data.items) ? data.items : []).slice(0, maxItems);
		// `api` already passed `resolveSafeOutboundUrl` and `safeOutboundRequest` validates DNS at connect time.
		const safeRoot = externalAssetRootFromApi(api);
		const enriched: AssetItem[] = [];
		for (let i = 0; i < rawItems.length; i += PROBE_CONCURRENCY) {
			const batch = rawItems.slice(i, i + PROBE_CONCURRENCY);
			const results = await Promise.all(
				batch.map(async (item) => {
					const rawUrl = typeof item?.url === "string" ? item.url : "";
					const dims =
						safeRoot && rawUrl.toLowerCase().endsWith(".png")
							? await probePngDimensions(safeRoot, rawUrl)
							: undefined;
					return sanitizeAssetItem(item, dims);
				}),
			);
			for (const entry of results) {
				if (entry !== null) enriched.push(entry);
			}
		}
		return { count: typeof data.count === "number" ? data.count : enriched.length, items: enriched };
	} catch {
		return { count: 0, items: [] };
	}
}

/** Lists packs from an optional external asset catalog sidecar. */
export async function listExternalAssetPacks(
	assetApiUrl: string,
	args: { kind?: string; query?: string },
): Promise<{ packs: AssetPack[] }> {
	const api = await resolveSafeOutboundUrl(assetApiUrl);
	if (!api) return { packs: [] };
	try {
		const params = new URLSearchParams();
		if (args.kind) params.set("kind", args.kind);
		if (args.query) params.set("q", args.query);
		const data = await fetchBoundedJson<{ packs?: RawCatalogPack[] }>(
			`${api}/packs?${params}`,
			{ redirect: "error", signal: AbortSignal.timeout(5000), allowQuery: true },
			MAX_CATALOG_JSON_BYTES,
		);
		const packs = (Array.isArray(data?.packs) ? data.packs : [])
			.filter((p): p is RawCatalogPack & { pack: string } => typeof p?.pack === "string" && p.pack.length > 0)
			.map((p) => ({
				pack: p.pack,
				kind: typeof p.kind === "string" ? p.kind : "image",
				count: typeof p.count === "number" && Number.isFinite(p.count) ? Math.trunc(p.count) : 0,
				samples: Array.isArray(p.samples) ? p.samples.filter((s): s is string => typeof s === "string") : [],
				...(typeof p.license === "string" ? { license: p.license } : {}),
			}));
		return { packs };
	} catch {
		return { packs: [] };
	}
}
