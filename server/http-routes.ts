// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Marsmensch <928334+Marsmensch@users.noreply.github.com>
// HTTP routes for Arcade GameLab:
// - Sandboxed live game iframe page (`GAME_PATH`)
// - 100% Native TypeScript privacy-vetted offline HTML export (`GAME_PATH/export/...`)
// - Built-in zero-sidecar Pixel Forge PNG strips & zero-fetch JS runtime (`FORGE_PATH`)
// - Dynamic per-lab PWA web manifest (`MANIFEST_PATH`)

import {
	type Ctx,
	checkValue,
	contribute,
	type FacetHost,
	type PiRoamPrincipal,
	withTicks,
} from "@earendil-works/pi-roam/v1";
import { Http, type HttpRequest, type HttpResponse } from "@earendil-works/pi-roam/v1/server";
import {
	escapeHtmlText,
	escapeRegExp,
	findTagEnd,
	injectDownloadButton,
	injectIntoHead,
	isSafeAssetBaseUrl,
	OFFLINE_CSP_META,
	safeLocalAssetRel,
	scanPrivacyLeaks,
	skipHtmlComment,
	slugifyGameTitle,
	stripCspAndRefreshMeta,
	stripMetadataForExport,
} from "../audit.ts";
import {
	DEFAULT_SOURCES,
	FORGE_PATH,
	GAME_MESSAGE,
	GAME_PATH,
	GameId,
	LabApp,
	MANIFEST_PATH,
	RobotKind,
} from "../contract.ts";
import { formatLabTitle } from "../messages.ts";
import { buildPixelForgeRuntimeJs } from "../pixel-forge.ts";
import { arcadePlugin } from "../plugin.ts";
import { collectPrivacyNames } from "../store/mappers.ts";
import { ArcadeStore } from "../store.ts";
import {
	activeStudioSettings,
	externalAssetRootFromApi,
	FALLBACK_ROBOT_SETTINGS,
	MAX_EXTERNAL_REFS,
} from "./external-assets.ts";
import {
	authorizeRobotRoute,
	FORGE_PNG_REF_RE,
	FORGED_PNG_NAME_RE,
	guessMime,
	resolveSafeOutboundUrl,
	SAFE_EXTERNAL_ASSET_RE,
	safeOutboundRequest,
} from "./http-utils.ts";

/** Shared ephemeral in-memory Storage shim for sandboxed iframes & offline file:// exports (zero persistence). */
const STORAGE_SHIM_BODY =
	'function memStore(){var d=Object.create(null);return{getItem:function(k){return Object.prototype.hasOwnProperty.call(d,k)?d[k]:null;},setItem:function(k,v){d[String(k)]=String(v);},removeItem:function(k){delete d[String(k)];},clear:function(){d=Object.create(null);},key:function(i){var ks=Object.keys(d);return i>=0&&i<ks.length?ks[i]:null;},get length(){return Object.keys(d).length;}};}["localStorage","sessionStorage"].forEach(function(n){try{void window[n];}catch(_){try{Object.defineProperty(window,n,{value:memStore(),configurable:true});}catch(__){}}});';

const STORAGE_SHIM_SCRIPT = `<script>(function(){${STORAGE_SHIM_BODY}})();</script>`;

export function relayScriptFor(origin: string, forgeDataMap: Readonly<Record<string, string>> = {}): string {
	const safeOrigin = JSON.stringify(origin).replaceAll("<", "\\u003c");
	// Resolve `/x/arcade.gamelab/forge/pf-*.png` directly from server-inlined data URIs inside opaque-origin
	// (`sandbox allow-scripts`) iframes so Chrome never sends `Sec-Fetch-Site: cross-site` to Pi Roam's HTTP router
	// (which rejects cross-site plugin fetches with 403 / ERR_BLOCKED_BY_ORB).
	const safeForgeMap = JSON.stringify(forgeDataMap).replaceAll("<", "\\u003c").replaceAll("-->", "--\\>");
	const forgePathLower = FORGE_PATH.toLowerCase();
	const forgeImgShim = `(function(){var F=${safeForgeMap};var P="${forgePathLower}/";var R=function(v){if(typeof v!=="string")return v;var low=v.toLowerCase();var i=low.indexOf(P);if(i===-1)return v;var k=low.slice(i).split(/[?#]/,1)[0];return Object.prototype.hasOwnProperty.call(F,k)?F[k]:v;};var d=Object.getOwnPropertyDescriptor(HTMLImageElement.prototype,"src");if(d&&d.set){Object.defineProperty(HTMLImageElement.prototype,"src",{set:function(v){if(typeof v==="string"&&v.toLowerCase().indexOf(P)!==-1){this.removeAttribute("crossorigin");v=R(v);}d.set.call(this,v);},get:d.get});}var sa=HTMLImageElement.prototype.setAttribute;if(sa){HTMLImageElement.prototype.setAttribute=function(n,v){if(typeof n==="string"&&n.toLowerCase()==="src"&&typeof v==="string"&&v.toLowerCase().indexOf(P)!==-1){this.removeAttribute("crossorigin");v=R(v);}return sa.call(this,n,v);};}})();`;
	return `<script>(function(){${STORAGE_SHIM_BODY}${forgeImgShim}var O=${safeOrigin},q=[],t=0;function send(){t=0;if(!q.length)return;try{parent.postMessage({"${GAME_MESSAGE}":"errors",errors:q.splice(0)},O);}catch(e){}}function push(m){if(q.length<20)q.push(String(m).slice(0,2000));if(!t)t=setTimeout(send,200);}window.addEventListener("error",function(e){push((e.message||"Error")+(e.lineno?" (line "+e.lineno+")":""));});window.addEventListener("unhandledrejection",function(e){push("Unhandled promise: "+(e.reason&&e.reason.message||e.reason));});window.addEventListener("keydown",function(e){if(e.key==="Escape"){try{parent.postMessage({"${GAME_MESSAGE}":"exit"},O);}catch(_){}}});})();</script>`;
}

const FONT_ONLY_HOSTS = new Set(["fonts.googleapis.com", "fonts.gstatic.com"]);

const APP_ICON_SVG =
	'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 160 160" width="160" height="160"><rect x="12" y="16" width="136" height="132" rx="28" fill="#1e1b4b" stroke="#6366f1" stroke-width="6"/><rect x="76" y="4" width="8" height="16" rx="4" fill="#6366f1"/><circle cx="80" cy="8" r="7" fill="#fbbf24"/><rect x="28" y="38" width="104" height="58" rx="16" fill="#0f172a" stroke="#312e81" stroke-width="3"/><rect x="46" y="54" width="22" height="26" rx="6" fill="#22d3ee"/><rect x="92" y="54" width="22" height="26" rx="6" fill="#22d3ee"/><rect x="52" y="59" width="6" height="6" rx="2" fill="#f8fafc"/><rect x="98" y="59" width="6" height="6" rx="2" fill="#f8fafc"/><rect x="44" y="110" width="24" height="8" rx="3" fill="#6366f1"/><rect x="52" y="102" width="8" height="24" rx="3" fill="#6366f1"/><circle cx="102" cy="114" r="7" fill="#22d3ee"/><circle cx="120" cy="108" r="7" fill="#fbbf24"/></svg>';

const MAX_LIVE_FORGE_PNGS = 128;

const STATIC_FORGE_ATTR_RE = new RegExp(
	`(\\bsrc\\s*=\\s*)(["'])(?:https?:\\/\\/[^"'\\s<>]{1,256})?${escapeRegExp(FORGE_PATH)}\\/pf-([0-9a-f]{16})\\.png(?:[?#][^"'\\s<>]{0,256})?\\2`,
	"gi",
);
const STATIC_FORGE_CSS_RE = new RegExp(
	`(\\burl\\(\\s*)(["']?)(?:https?:\\/\\/[^"'\\s)<>]{1,256})?${escapeRegExp(FORGE_PATH)}\\/pf-([0-9a-f]{16})\\.png(?:[?#][^"'\\s)<>]{0,256})?\\2(\\s*\\))`,
	"gi",
);
const FORGE_RUNTIME_SRC_RE = new RegExp(
	`^(?:https?:\\/\\/[^"'\\s]+)?${escapeRegExp(FORGE_PATH)}\\/pixel-forge\\.min\\.js(?:\\?[^"'#]*)?(?:#[^"']*)?$`,
	"i",
);
const FORGE_EXPORT_SRC_RE = new RegExp(
	`(?:^|[^"'\\s])${escapeRegExp(FORGE_PATH)}\\/pixel-forge\\.min\\.js(?:\\?[^"'#]*)?(?:#[^"']*)?$`,
	"i",
);

/** Escapes `</script` and `<!--` per WHATWG HTML5 script-data restrictions before inlining JS into `<script>`. */
export function escapeInlineJs(js: string): string {
	return js.replace(/<\/script/gi, "<\\/script").replaceAll("<!--", "<\\!--");
}

function isAsciiSpace(c: number): boolean {
	return c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0c || c === 0x0d;
}

function isTagBoundary(c: number): boolean {
	return Number.isNaN(c) || isAsciiSpace(c) || c === 47 || c === 62;
}

/** Quote-aware O(N) attribute reader on a single opening HTML tag (ignores `data-src` when reading `src`). */
function readTagAttr(openTag: string, targetName: string): string | null {
	const n = openTag.length;
	const target = targetName.toLowerCase();
	let i = 1;
	// Skip tag name
	while (
		i < n &&
		!isAsciiSpace(openTag.charCodeAt(i)) &&
		openTag.charCodeAt(i) !== 47 &&
		openTag.charCodeAt(i) !== 62
	) {
		i++;
	}
	while (i < n) {
		while (i < n && (isAsciiSpace(openTag.charCodeAt(i)) || openTag.charCodeAt(i) === 47)) i++;
		if (i >= n || openTag.charCodeAt(i) === 62) break;
		const nameStart = i;
		while (
			i < n &&
			!isAsciiSpace(openTag.charCodeAt(i)) &&
			openTag.charCodeAt(i) !== 61 &&
			openTag.charCodeAt(i) !== 47 &&
			openTag.charCodeAt(i) !== 62
		) {
			i++;
		}
		const attrName = openTag.slice(nameStart, i).toLowerCase();
		while (i < n && isAsciiSpace(openTag.charCodeAt(i))) i++;
		let value: string | null = null;
		if (i < n && openTag.charCodeAt(i) === 61) {
			i++;
			while (i < n && isAsciiSpace(openTag.charCodeAt(i))) i++;
			if (i < n) {
				const q = openTag.charCodeAt(i);
				if (q === 34 || q === 39) {
					const endQ = openTag.indexOf(q === 34 ? '"' : "'", i + 1);
					if (endQ < 0) break;
					value = openTag.slice(i + 1, endQ);
					i = endQ + 1;
				} else {
					const valStart = i;
					while (i < n && !isAsciiSpace(openTag.charCodeAt(i)) && openTag.charCodeAt(i) !== 62) i++;
					value = openTag.slice(valStart, i);
				}
			}
		}
		if (attrName === target && value !== null) return value;
	}
	return null;
}

const RAW_HTML_BLOCKS = ["script", "style", "textarea", "title", "xmp"] as const;

function skipRawBlock(html: string, lower: string, lt: number, exceptTag?: string): number {
	const n = html.length;
	for (const tag of RAW_HTML_BLOCKS) {
		if (tag === exceptTag) continue;
		if (!lower.startsWith(`<${tag}`, lt)) continue;
		if (!isTagBoundary(lower.charCodeAt(lt + 1 + tag.length))) continue;
		const openEnd = findTagEnd(html, lt);
		if (openEnd < 0) return n;
		const closeNeedle = `</${tag}`;
		let search = openEnd + 1;
		while (search < n) {
			const closeIdx = lower.indexOf(closeNeedle, search);
			if (closeIdx < 0) return n;
			if (isTagBoundary(lower.charCodeAt(closeIdx + closeNeedle.length))) {
				const closeGt = html.indexOf(">", closeIdx + closeNeedle.length);
				return closeGt >= 0 ? closeGt + 1 : n;
			}
			search = closeIdx + closeNeedle.length;
		}
		return n;
	}
	return -1;
}

/**
 * Linear O(N) quote-aware `<script src="...">\s*</script>` replacer (zero ReDoS at 512 KB).
 * Skips HTML comments and non-script raw blocks (`<style>`, `<textarea>`, `<title>`, `<xmp>`).
 */
export function replaceExternalScriptTags(
	html: string,
	matchSrc: (src: string) => boolean,
	buildReplacement: () => string,
	maxBytes?: number,
): { readonly html: string; readonly replaced: number; readonly overflowed: boolean } {
	const n = html.length;
	const lower = html.toLowerCase();
	const out: string[] = [];
	let pos = 0;
	let last = 0;
	let replaced = 0;
	let cachedRepl: string | null = null;
	let projectedBytes = maxBytes !== undefined ? Buffer.byteLength(html, "utf8") : 0;

	while (pos < n) {
		const lt = html.indexOf("<", pos);
		if (lt < 0) break;
		if (lower.startsWith("<!--", lt)) {
			const end = skipHtmlComment(html, lt);
			if (end < 0) break;
			pos = end;
			continue;
		}
		if (lower.startsWith("<script", lt) && isTagBoundary(lower.charCodeAt(lt + 7))) {
			const openEnd = findTagEnd(html, lt);
			if (openEnd < 0) break;
			let search = openEnd + 1;
			let closeIdx = -1;
			let closeGt = -1;
			while (search < n) {
				const idx = lower.indexOf("</script", search);
				if (idx < 0) break;
				if (isTagBoundary(lower.charCodeAt(idx + 8))) {
					closeIdx = idx;
					closeGt = html.indexOf(">", idx + 8);
					break;
				}
				search = idx + 8;
			}
			if (closeIdx < 0 || closeGt < 0) break;
			const openTag = html.slice(lt, openEnd + 1);
			const src = readTagAttr(openTag, "src");
			if (src !== null && matchSrc(src)) {
				let wsOnly = true;
				for (let k = openEnd + 1; k < closeIdx; k++) {
					if (!isAsciiSpace(html.charCodeAt(k))) {
						wsOnly = false;
						break;
					}
				}
				if (wsOnly) {
					if (cachedRepl === null) cachedRepl = buildReplacement();
					if (maxBytes !== undefined) {
						const delta =
							Buffer.byteLength(cachedRepl, "utf8") - Buffer.byteLength(html.slice(lt, closeGt + 1), "utf8");
						if (projectedBytes + delta > maxBytes) {
							return { html, replaced: 0, overflowed: true };
						}
						projectedBytes += delta;
					}
					out.push(html.slice(last, lt), cachedRepl);
					last = closeGt + 1;
					replaced++;
				}
			}
			pos = closeGt + 1;
			continue;
		}
		const rawEnd = skipRawBlock(html, lower, lt, "script");
		if (rawEnd >= 0) {
			pos = rawEnd;
			continue;
		}
		pos = lt + 1;
	}

	if (replaced === 0) return { html, replaced: 0, overflowed: false };
	out.push(html.slice(last));
	return { html: out.join(""), replaced, overflowed: false };
}

/**
 * Linear O(N) quote-aware inner-HTML replacer for `<title>` and `<h1>` (zero ReDoS at 512 KB).
 * Skips HTML comments and raw blocks (`<script>`, `<style>`, `<textarea>`, `<xmp>`).
 */
export function replaceElementInner(
	html: string,
	tagName: string,
	replaceAll: boolean,
	transform: (inner: string) => string,
): string {
	const n = html.length;
	const lower = html.toLowerCase();
	const tagLower = tagName.toLowerCase();
	const openNeedle = `<${tagLower}`;
	const closeNeedle = `</${tagLower}`;
	const out: string[] = [];
	let pos = 0;
	let last = 0;

	while (pos < n) {
		const lt = html.indexOf("<", pos);
		if (lt < 0) break;
		if (lower.startsWith("<!--", lt)) {
			const end = skipHtmlComment(html, lt);
			if (end < 0) break;
			pos = end;
			continue;
		}
		if (lower.startsWith(openNeedle, lt) && isTagBoundary(lower.charCodeAt(lt + openNeedle.length))) {
			const openEnd = findTagEnd(html, lt);
			if (openEnd < 0) break;
			let search = openEnd + 1;
			let closeIdx = -1;
			let closeGt = -1;
			while (search < n) {
				const idx = lower.indexOf(closeNeedle, search);
				if (idx < 0) break;
				if (isTagBoundary(lower.charCodeAt(idx + closeNeedle.length))) {
					closeIdx = idx;
					closeGt = html.indexOf(">", idx + closeNeedle.length);
					break;
				}
				search = idx + closeNeedle.length;
			}
			if (closeIdx < 0 || closeGt < 0) break;
			const openTag = html.slice(lt, openEnd + 1);
			const inner = html.slice(openEnd + 1, closeIdx);
			const closeTag = html.slice(closeIdx, closeGt + 1);
			out.push(html.slice(last, lt), openTag, transform(inner), closeTag);
			last = closeGt + 1;
			pos = closeGt + 1;
			if (!replaceAll) break;
			continue;
		}
		const rawEnd = skipRawBlock(html, lower, lt, tagLower);
		if (rawEnd >= 0) {
			pos = rawEnd;
			continue;
		}
		pos = lt + 1;
	}

	if (last === 0) return html;
	out.push(html.slice(last));
	return out.join("");
}

const MAX_CONCURRENT_EXPORTS = 4;
let activeExports = 0;

function gameCsp(origin: string, sources: readonly string[], assetBaseUrl: string): string {
	const scriptHosts = sources.filter((h) => !FONT_ONLY_HOSTS.has(h.toLowerCase())).map((h) => `https://${h}`);
	const allHosts = sources.map((h) => `https://${h}`);
	const forgeOrigin = `${origin}${FORGE_PATH}/`;
	const safeBase = isSafeAssetBaseUrl(assetBaseUrl) ? assetBaseUrl.trim() : "";
	const rawExtra = safeBase.startsWith("/") ? `${origin}${safeBase}` : safeBase;
	const extraAsset = rawExtra ? `${rawExtra.replace(/\/+$/, "")}/` : "";
	const mediaSources = [
		"'self'",
		"data:",
		"blob:",
		forgeOrigin,
		...(extraAsset ? [extraAsset] : []),
		...allHosts,
	].join(" ");
	const scriptSources = [
		"'unsafe-inline'",
		"'wasm-unsafe-eval'",
		"blob:",
		forgeOrigin,
		...(extraAsset ? [extraAsset] : []),
		...scriptHosts,
	].join(" ");
	return [
		"sandbox allow-scripts allow-pointer-lock",
		"default-src 'none'",
		`script-src ${scriptSources}`,
		`style-src 'unsafe-inline' ${mediaSources}`,
		`img-src ${mediaSources}`,
		`media-src ${mediaSources}`,
		`font-src ${mediaSources}`,
		"connect-src 'none'",
		"form-action 'none'",
		"base-uri 'none'",
		`frame-ancestors ${origin}`,
	].join("; ");
}

export function serveHttpRoutes(host: FacetHost<PiRoamPrincipal>): void {
	contribute(host, arcadePlugin.id("routes"), (self) => {
		self.contribute(Http, {
			routes: {
				[`GET ${GAME_PATH}/:workspace/:robot/:game`]: { handler: (request, ctx) => gamePage(request, ctx) },
				[`GET ${GAME_PATH}/export/:workspace/:robot/:game`]: {
					handler: (request, ctx) => exportGamePage(request, ctx),
				},
				[`GET ${FORGE_PATH}/pixel-forge.min.js`]: {
					public: true,
					handler: async () => {
						const bytes = new TextEncoder().encode(buildPixelForgeRuntimeJs());
						return {
							kind: "bytes",
							mime: "application/javascript; charset=utf-8",
							size: bytes.byteLength,
							inline: true,
							read: async (offset, length) => bytes.slice(offset, offset + length),
							headers: {
								"Cache-Control": "public, max-age=3600",
								"Access-Control-Allow-Origin": "*",
								"Cross-Origin-Resource-Policy": "cross-origin",
								"X-Content-Type-Options": "nosniff",
							},
						};
					},
				},
				[`GET ${FORGE_PATH}/logo.svg`]: {
					public: true,
					handler: async () => {
						const bytes = new TextEncoder().encode(APP_ICON_SVG);
						return {
							kind: "bytes",
							mime: "image/svg+xml; charset=utf-8",
							size: bytes.byteLength,
							inline: true,
							read: async (offset, length) => bytes.slice(offset, offset + length),
							headers: {
								"Cache-Control": "public, max-age=86400",
								"X-Content-Type-Options": "nosniff",
							},
						};
					},
				},
				[`GET ${FORGE_PATH}/:file`]: { public: true, handler: (request, ctx) => forgedAssetRoute(request, ctx) },
				[`GET ${MANIFEST_PATH}/:workspace/:robot`]: {
					handler: (request, ctx) => dynamicManifestRoute(request, ctx),
				},
			},
			csp: { "frame-src": ["'self'"] },
		});
	});
}

export async function gamePage(request: HttpRequest, ctx: Ctx): Promise<HttpResponse> {
	const { game } = request.params;
	if (checkValue(GameId, game) !== undefined) return { kind: "html", status: 400, body: "" };
	const auth = await authorizeRobotRoute(request, ctx, "play");
	if (!auth.ok) return { kind: "html", status: auth.status, body: "" };

	const configures = withTicks(auth.ref, "configure") !== undefined;
	const store = await ctx.get(ArcadeStore, {});
	const page = await store.page({ robot: auth.robot, game: game as GameId }, ctx);
	if (page === null || (page.hidden && !configures)) return { kind: "html", status: 404, body: "" };
	const rRow = (await store.robots.one.page({ robot: auth.robot }, 1, ctx)).items[0];
	const { settings: studioSettings } = await activeStudioSettings(ctx);

	// Inline referenced built-in Pixel Forge PNG strips & runtime JS so sandboxed opaque-origin iframes load them
	// instantaneously without triggering cross-site 403 / ORB rejections from Pi Roam's HTTP middleware.
	let liveHtml = page.html;
	const forgeDataMap: Record<string, string> = {};
	const forgeHashes = new Set<string>();
	for (const m of liveHtml.matchAll(FORGE_PNG_REF_RE)) {
		if (m[1]) forgeHashes.add(m[1].toLowerCase());
		if (forgeHashes.size >= MAX_LIVE_FORGE_PNGS) break;
	}
	const forgePathLower = FORGE_PATH.toLowerCase();
	for (const hash of forgeHashes) {
		const b64 = await store.getForgedPng({ hash }, ctx);
		if (b64 !== null) {
			forgeDataMap[`${forgePathLower}/pf-${hash}.png`] = `data:image/png;base64,${b64}`;
		}
	}
	if (Object.keys(forgeDataMap).length > 0) {
		liveHtml = liveHtml.replace(STATIC_FORGE_ATTR_RE, (full, prefix: string, quote: string, hash: string) => {
			const key = `${forgePathLower}/pf-${hash.toLowerCase()}.png`;
			const uri = Object.hasOwn(forgeDataMap, key) ? forgeDataMap[key] : undefined;
			return uri !== undefined ? `${prefix}${quote}${uri}${quote}` : full;
		});
		liveHtml = liveHtml.replace(
			STATIC_FORGE_CSS_RE,
			(full, prefix: string, quote: string, hash: string, suffix: string) => {
				const key = `${forgePathLower}/pf-${hash.toLowerCase()}.png`;
				const uri = Object.hasOwn(forgeDataMap, key) ? forgeDataMap[key] : undefined;
				return uri !== undefined ? `${prefix}${quote}${uri}${quote}${suffix}` : full;
			},
		);
	}
	liveHtml = replaceExternalScriptTags(
		liveHtml,
		(src) => FORGE_RUNTIME_SRC_RE.test(src.trim()),
		() => `<script>${escapeInlineJs(buildPixelForgeRuntimeJs())}</script>`,
	).html;

	const body = injectIntoHead(liveHtml, relayScriptFor(request.origin, forgeDataMap));
	return {
		kind: "html",
		status: 200,
		body,
		headers: {
			"Content-Security-Policy": gameCsp(
				request.origin,
				rRow?.settings.sources ?? DEFAULT_SOURCES,
				studioSettings.sidecars.assetBaseUrl,
			),
			"X-Frame-Options": "SAMEORIGIN",
			"Cache-Control": "no-store",
		},
	};
}

/**
 * 100% Native TypeScript Privacy-Vetted Offline HTML Export:
 * - Audits & strips metadata BEFORE asset embedding (no multi-MB tokenizer spikes!)
 * - Safely rewrites origin/base paths without corrupting existing `./assets/...` references
 * - Embeds built-in Pixel Forge PNGs + pixel-forge.min.js + optional external assets (including CSS single-quoted URLs)
 * - Merges all child names into the privacy blocklist and fails closed on leaks or missing assets.
 */
export async function exportGamePage(request: HttpRequest, ctx: Ctx): Promise<HttpResponse> {
	const { game } = request.params;
	if (checkValue(GameId, game) !== undefined) return { kind: "error", status: 400 };
	const auth = await authorizeRobotRoute(request, ctx, "configure");
	if (!auth.ok) return { kind: "error", status: auth.status };
	if (activeExports >= MAX_CONCURRENT_EXPORTS) {
		return {
			kind: "json",
			status: 429,
			value: { ok: false, findings: ["Too many concurrent exports; try again in a moment."] },
		};
	}
	activeExports++;
	try {
		return await runExportGamePage(request, ctx, auth.robot, game as GameId);
	} finally {
		activeExports--;
	}
}

async function runExportGamePage(
	request: HttpRequest,
	ctx: Ctx,
	robot: import("../contract.ts").RobotId,
	game: GameId,
): Promise<HttpResponse> {
	const exportSignal = AbortSignal.timeout(30_000);
	const store = await ctx.get(ArcadeStore, {});
	const page = await store.page({ robot, game }, ctx);
	if (page === null) return { kind: "error", status: 404 };
	const allRobots = (await store.robots.all.page({}, 100, ctx)).items;
	const rRow = allRobots.find((r) => r.robot === robot);
	const { settings: studioSettings } = await activeStudioSettings(ctx);
	// Auto-learn child/robot names across all labs visible to this parent/editor (blocks sibling names in shared exports too!).
	const visibleRobots = [];
	for (const candidate of allRobots) {
		if (candidate.robot === robot) {
			visibleRobots.push(candidate);
			continue;
		}
		try {
			const cRef = await ctx.get(RobotKind.contract, { workspace: candidate.workspace, thing: candidate.robot });
			if (withTicks(cRef, "play") !== undefined) visibleRobots.push(candidate);
		} catch {}
	}
	const childNames = collectPrivacyNames(visibleRobots);
	const blocklist = studioSettings.strictPrivacyFilter ? [...studioSettings.privacyBlocklist, ...childNames] : [];

	const rawRename = [...(request.query.get("renameTitle") ?? "")]
		.filter((ch) => {
			const c = ch.charCodeAt(0);
			return c > 0x1f && c !== 0x7f;
		})
		.join("")
		.trim()
		.slice(0, 80);
	let outHtml = stripMetadataForExport(page.html);
	let effectiveTitle = page.title;
	if (rawRename) {
		effectiveTitle = rawRename;
		const safeTitleHtml = escapeHtmlText(rawRename);
		outHtml = replaceElementInner(outHtml, "title", false, () => safeTitleHtml);
		if (page.title && page.title !== rawRename) {
			const escapedOld = escapeHtmlText(page.title);
			const patterns = escapedOld === page.title ? [page.title] : [escapedOld, page.title];
			const titleRe = new RegExp(patterns.map(escapeRegExp).join("|"), "g");
			outHtml = replaceElementInner(outHtml, "h1", true, (inner) => inner.replace(titleRe, () => safeTitleHtml));
		}
	}

	outHtml = outHtml.replaceAll(`${request.origin}${FORGE_PATH}`, FORGE_PATH);
	outHtml = outHtml.replaceAll(`${request.origin}/`, "/");
	const rawExtRoot = externalAssetRootFromApi(studioSettings.sidecars.assetApiUrl);
	const extRoot = rawExtRoot ? ((await resolveSafeOutboundUrl(rawExtRoot)) ?? "") : "";
	if (studioSettings.sidecars.assetBaseUrl) {
		const base = studioSettings.sidecars.assetBaseUrl.replace(/\/+$/, "");
		if (base) {
			outHtml = outHtml.replaceAll(`${request.origin}${base}`, "./assets");
			// Anchor to attribute/delimiter boundaries so external URLs like https://cdn.example/assets/... stay intact.
			const bareBaseRe = new RegExp(`(?<=["'\`(=\\s])${escapeRegExp(base)}(?=/|["'\`\\s)])`, "g");
			outHtml = outHtml.replace(bareBaseRe, "./assets");
		}
	}
	if (rawExtRoot) outHtml = outHtml.replaceAll(rawExtRoot, "./assets");

	outHtml = stripCspAndRefreshMeta(outHtml);

	let originHost = "";
	try {
		originHost = new URL(request.origin).hostname.replace(/^\[|\]$/g, "");
	} catch {}
	const exportBlocklist =
		originHost && originHost !== "localhost" && originHost !== "127.0.0.1" && originHost !== "::1"
			? [...blocklist, originHost]
			: blocklist;

	const filename = `${slugifyGameTitle(effectiveTitle)}.html`;
	const preLeaks = studioSettings.strictPrivacyFilter
		? [
				...new Set([
					...scanPrivacyLeaks(outHtml, exportBlocklist),
					...scanPrivacyLeaks(`${effectiveTitle} ${filename}`, exportBlocklist),
				]),
			]
		: [];
	if (preLeaks.length > 0) {
		return { kind: "json", status: 422, value: { ok: false, findings: [...preLeaks] } };
	}

	// Inline built-in pixel-forge.min.js if referenced (linear O(N), accepts optional ?query/#hash)
	let forgeInlineScript = "";
	outHtml = replaceExternalScriptTags(
		outHtml,
		(src) => FORGE_EXPORT_SRC_RE.test(src.trim()),
		() => {
			if (!forgeInlineScript) {
				forgeInlineScript = `<script>${escapeInlineJs(buildPixelForgeRuntimeJs())}</script>`;
			}
			return forgeInlineScript;
		},
	).html;

	// Embed built-in Pixel Forge PNGs from ArcadeStore AND optional external catalog assets
	const dataList: string[] = [];
	const dataIdx: Record<string, number> = {};
	const missingAssets: string[] = [];
	const MAX_EXPORT_HTML_BYTES = 25 * 1024 * 1024;
	let exportOverflowed = false;

	const safeReplaceAll = (needle: string, repl: string) => {
		if (!outHtml.includes(needle)) return;
		const parts = outHtml.split(needle);
		const projected =
			Buffer.byteLength(outHtml, "utf8") +
			(parts.length - 1) * (Buffer.byteLength(repl, "utf8") - Buffer.byteLength(needle, "utf8"));
		if (projected <= MAX_EXPORT_HTML_BYTES) {
			outHtml = parts.join(repl);
		} else {
			exportOverflowed = true;
		}
	};

	const addAsset = (uri: string, keys: readonly string[]) => {
		const idx = dataList.length;
		dataList.push(uri);
		for (const k of new Set(keys)) {
			dataIdx[k] = idx;
			safeReplaceAll(`src="${k}"`, `src="${uri}"`);
			safeReplaceAll(`src='${k}'`, `src='${uri}'`);
			safeReplaceAll(`url(${k})`, `url(${uri})`);
			safeReplaceAll(`url("${k}")`, `url("${uri}")`);
			safeReplaceAll(`url('${k}')`, `url('${uri}')`);
		}
	};

	const forgeMatchVariants = new Map<string, Set<string>>();
	for (const m of outHtml.matchAll(FORGE_PNG_REF_RE)) {
		if (!m[1]) continue;
		const hash = m[1].toLowerCase();
		let variants = forgeMatchVariants.get(hash);
		if (!variants) {
			variants = new Set<string>();
			forgeMatchVariants.set(hash, variants);
		}
		if (m[0]) variants.add(m[0]);
	}
	for (const [hash, variants] of forgeMatchVariants) {
		const b64 = await store.getForgedPng({ hash }, ctx);
		if (b64 === null) {
			missingAssets.push(`${FORGE_PATH}/pf-${hash}.png`);
			continue;
		}
		const keys = [`${FORGE_PATH}/pf-${hash}.png`, `pf-${hash}.png`];
		for (const rawName of variants) {
			keys.push(rawName, `${FORGE_PATH}/${rawName}`);
		}
		addAsset(`data:image/png;base64,${b64}`, keys);
	}

	const externalRefs = [...new Set(outHtml.match(SAFE_EXTERNAL_ASSET_RE) ?? [])];
	if (rawExtRoot && !extRoot && externalRefs.length > 0) {
		return {
			kind: "json",
			status: 422,
			value: {
				ok: false,
				findings: [
					"Configured external asset service failed outbound SSRF validation; cannot embed assets offline.",
				],
			},
		};
	}

	if (extRoot) {
		const refs = externalRefs;
		if (refs.length > MAX_EXTERNAL_REFS) {
			return {
				kind: "json",
				status: 422,
				value: {
					ok: false,
					findings: [`Too many external assets to bundle offline (${refs.length} > ${MAX_EXTERNAL_REFS}).`],
				},
			};
		}
		let totalEmbedBytes = 0;
		const MAX_TOTAL_EMBED_BYTES = 20 * 1024 * 1024;
		for (const rawRel of refs) {
			const rel = safeLocalAssetRel(rawRel);
			if (rel === null) continue;
			try {
				const res = await safeOutboundRequest(`${extRoot}/${encodeURI(rel)}`, {
					timeoutMs: 5000,
					maxBytes: 5 * 1024 * 1024,
					signal: exportSignal,
				});
				if (!res || !res.ok) {
					missingAssets.push(rel);
					continue;
				}
				const buf = res.body;
				totalEmbedBytes += buf.byteLength;
				if (totalEmbedBytes > MAX_TOTAL_EMBED_BYTES) {
					missingAssets.push("total embedded assets exceed 20MB");
					break;
				}
				if (rel.toLowerCase().endsWith(".js")) {
					const jsText = escapeInlineJs(buf.toString("utf8"));
					const enc = encodeURI(rel);
					const variants = new Set(
						[
							`./assets/${rel}`,
							`./assets/${enc}`,
							`assets/${rel}`,
							`assets/${enc}`,
							`/assets/${rel}`,
							`/assets/${enc}`,
						].map((v) => v.toLowerCase()),
					);
					const replacedRes = replaceExternalScriptTags(
						outHtml,
						(src) => variants.has(src.trim().split(/[?#]/, 1)[0]!.toLowerCase()),
						() => `<script>${jsText}</script>`,
						MAX_EXPORT_HTML_BYTES,
					);
					if (replacedRes.overflowed) {
						exportOverflowed = true;
						break;
					}
					outHtml = replacedRes.html;
					continue;
				}
				const uri = `data:${guessMime(rel)};base64,${buf.toString("base64")}`;
				const enc = encodeURI(rel);
				addAsset(uri, [
					`./assets/${rel}`,
					`./assets/${enc}`,
					`assets/${rel}`,
					`assets/${enc}`,
					`/assets/${rel}`,
					`/assets/${enc}`,
				]);
			} catch {
				missingAssets.push(rel);
			}
		}
	}

	if (exportOverflowed) {
		return {
			kind: "json",
			status: 422,
			value: {
				ok: false,
				findings: ["Exported offline HTML exceeded the 25 MB safety limit."],
			},
		};
	}

	if (missingAssets.length > 0) {
		return {
			kind: "json",
			status: 422,
			value: {
				ok: false,
				findings: [
					`Missing referenced asset(s) cannot be embedded offline: ${missingAssets.slice(0, 6).join(", ")}`,
				],
			},
		};
	}

	let resolver = "";
	if (dataList.length > 0) {
		const safeJson = (v: unknown) => JSON.stringify(v).replaceAll("<", "\\u003c").replaceAll("-->", "--\\>");
		resolver =
			`<script>(function(){const D=${safeJson(dataList)},M=Object.assign(Object.create(null),${safeJson(dataIdx)});` +
			"const R=(u)=>{if(typeof u!=='string')return u;if(u in M)return D[M[u]];" +
			"try{const d=decodeURI(u);if(d in M)return D[M[d]];}catch{}" +
			"const c=u.replace(/^\\.\\//,'');if(c in M)return D[M[c]];if('./'+c in M)return D[M['./'+c]];return u;};" +
			"for(const P of [HTMLImageElement.prototype,HTMLAudioElement.prototype,HTMLSourceElement.prototype]){" +
			"const d=Object.getOwnPropertyDescriptor(P,'src');" +
			"if(d&&d.set){Object.defineProperty(P,'src',{set(v){d.set.call(this,R(v));},get(){return d.get.call(this);}});}}" +
			"const OA=window.Audio;window.Audio=function(u){return new OA(R(u));};window.Audio.prototype=OA.prototype;" +
			"})();</script>";
	}
	// Always place `<meta charset="utf-8">` and `OFFLINE_CSP_META` FIRST inside `<head>`, before scripts & base64 data!
	const headPayload = [
		'<meta charset="utf-8">',
		OFFLINE_CSP_META,
		STORAGE_SHIM_SCRIPT,
		...(resolver ? [resolver] : []),
	].join("\n");
	if (Buffer.byteLength(outHtml, "utf8") + Buffer.byteLength(headPayload, "utf8") > MAX_EXPORT_HTML_BYTES) {
		return {
			kind: "json",
			status: 422,
			value: {
				ok: false,
				findings: ["Exported offline HTML exceeded the 25 MB safety limit."],
			},
		};
	}
	outHtml = injectIntoHead(outHtml, headPayload);

	// Final privacy guard on assembled output (exclude our own deterministic WASM+weights Pixel Forge bundle
	// so random 3-letter sequences inside base64 neural weights never trigger false-positive child-name blocks).
	if (studioSettings.strictPrivacyFilter) {
		const scanTarget = forgeInlineScript ? outHtml.replaceAll(forgeInlineScript, "") : outHtml;
		const finalLeaks = scanPrivacyLeaks(scanTarget, exportBlocklist);
		if (finalLeaks.length > 0) {
			return { kind: "json", status: 422, value: { ok: false, findings: [...finalLeaks] } };
		}
	}

	if (studioSettings.includeDownloadButton) {
		outHtml = injectDownloadButton(outHtml, filename, rRow?.settings.language ?? "en").html;
	}

	const bytes = new TextEncoder().encode(outHtml);
	return {
		kind: "bytes",
		mime: "text/html; charset=utf-8",
		size: bytes.byteLength,
		download: filename,
		read: async (offset, length) => bytes.slice(offset, offset + length),
		headers: {
			"Content-Disposition": `attachment; filename="${filename}"; filename*=UTF-8''${encodeURIComponent(filename)}`,
			"Cache-Control": "no-store",
		},
	};
}

/** Serves forged Pixel Forge PNG strips directly from ArcadeStore's SQLite cache (zero sidecar). */
async function forgedAssetRoute(request: HttpRequest, ctx: Ctx): Promise<HttpResponse> {
	const file = request.params.file ?? "";
	const match = FORGED_PNG_NAME_RE.exec(file);
	if (!match?.[1]) return { kind: "error", status: 404 };
	const store = await ctx.get(ArcadeStore, {});
	const b64 = await store.getForgedPng({ hash: match[1].toLowerCase() }, ctx);
	if (b64 === null) return { kind: "error", status: 404 };
	const bytes = Buffer.from(b64, "base64");
	return {
		kind: "bytes",
		mime: "image/png",
		size: bytes.byteLength,
		inline: true,
		read: async (offset, length) => bytes.subarray(offset, offset + length),
		headers: {
			"Cache-Control": "public, max-age=31536000, immutable",
			"Access-Control-Allow-Origin": "*",
			"Cross-Origin-Resource-Policy": "cross-origin",
			"X-Content-Type-Options": "nosniff",
		},
	};
}

/** Serves a dynamic PWA web manifest tailored to any lab's live child name, robot name, and theme preset. */
async function dynamicManifestRoute(request: HttpRequest, ctx: Ctx): Promise<HttpResponse> {
	const auth = await authorizeRobotRoute(request, ctx, "play");
	if (!auth.ok) return { kind: "error", status: auth.status };
	const store = await ctx.get(ArcadeStore, {});
	const rRow = (await store.robots.one.page({ robot: auth.robot }, 1, ctx)).items[0];
	const s = rRow?.settings ?? FALLBACK_ROBOT_SETTINGS;
	const themeBg: Record<string, string> = {
		cyber: "#071b33",
		celestial: "#1c0f42",
		forest: "#0a241b",
		ocean: "#071f33",
		classic: "#0a1628",
		auto: "#0a1628",
	};
	const bg = themeBg[s.theme] ?? "#0a1628";
	const name = formatLabTitle(s.child, s.language);
	const rawStart = request.query.get("start") ?? "";
	let safeStart = `/?app=${LabApp}`;
	if (rawStart.startsWith("/") && !rawStart.startsWith("//") && !/[\\\r\n\0]/.test(rawStart)) {
		try {
			const parsed = new URL(rawStart, "https://origin.invalid");
			if (parsed.origin === "https://origin.invalid") {
				// Whitelist ONLY pathname + `app` query param (never bake invite/session/token query params into start_url!)
				const appParam = parsed.searchParams.get("app");
				const cleanQuery = appParam ? `?app=${encodeURIComponent(appParam)}` : "";
				safeStart = `${parsed.pathname}${cleanQuery}`;
			}
		} catch {}
	}
	return {
		kind: "json",
		status: 200,
		value: {
			id: `/gamelab/${auth.robot}`,
			name,
			short_name: s.robot || "GameLab",
			display: "standalone",
			scope: "/",
			background_color: bg,
			theme_color: bg,
			start_url: safeStart,
			icons: [
				{
					src: `${FORGE_PATH}/logo.svg`,
					sizes: "any",
					type: "image/svg+xml",
					purpose: "any maskable",
				},
			],
		},
		headers: {
			"Cache-Control": "private, no-store",
			Vary: "Authorization",
		},
	};
}
