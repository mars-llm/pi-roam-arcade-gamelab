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
	injectDownloadButton,
	isSafeAssetBaseUrl,
	safeLocalAssetRel,
	scanPrivacyLeaks,
	slugifyGameTitle,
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

function relayScriptFor(origin: string, forgeDataMap: Readonly<Record<string, string>> = {}): string {
	const safeOrigin = JSON.stringify(origin).replaceAll("<", "\\u003c");
	// Resolve `/x/arcade.gamelab/forge/pf-*.png` directly from server-inlined data URIs inside opaque-origin
	// (`sandbox allow-scripts`) iframes so Chrome never sends `Sec-Fetch-Site: cross-site` to Pi Roam's HTTP router
	// (which rejects cross-site plugin fetches with 403 / ERR_BLOCKED_BY_ORB).
	const safeForgeMap = JSON.stringify(forgeDataMap).replaceAll("<", "\\u003c").replaceAll("-->", "--\\>");
	const forgeImgShim = `(function(){var F=${safeForgeMap};var R=function(v){if(typeof v!=="string")return v;var i=v.indexOf("${FORGE_PATH}/");if(i===-1)return v;var k=v.slice(i);return Object.prototype.hasOwnProperty.call(F,k)?F[k]:v;};var d=Object.getOwnPropertyDescriptor(HTMLImageElement.prototype,"src");if(d&&d.set){Object.defineProperty(HTMLImageElement.prototype,"src",{set:function(v){if(typeof v==="string"&&v.indexOf("${FORGE_PATH}/")!==-1){this.removeAttribute("crossorigin");v=R(v);}d.set.call(this,v);},get:d.get});}var sa=HTMLImageElement.prototype.setAttribute;if(sa){HTMLImageElement.prototype.setAttribute=function(n,v){if(typeof n==="string"&&n.toLowerCase()==="src"&&typeof v==="string"&&v.indexOf("${FORGE_PATH}/")!==-1){this.removeAttribute("crossorigin");v=R(v);}return sa.call(this,n,v);};}})();`;
	return `<script>(function(){${STORAGE_SHIM_BODY}${forgeImgShim}var O=${safeOrigin},q=[],t=0;function send(){t=0;if(!q.length)return;try{parent.postMessage({"${GAME_MESSAGE}":"errors",errors:q.splice(0)},O);}catch(e){}}function push(m){if(q.length<20)q.push(String(m).slice(0,2000));if(!t)t=setTimeout(send,200);}window.addEventListener("error",function(e){push((e.message||"Error")+(e.lineno?" (line "+e.lineno+")":""));});window.addEventListener("unhandledrejection",function(e){push("Unhandled promise: "+(e.reason&&e.reason.message||e.reason));});window.addEventListener("keydown",function(e){if(e.key==="Escape"){try{parent.postMessage({"${GAME_MESSAGE}":"exit"},O);}catch(_){}}});})();</script>`;
}

const OFFLINE_CSP_META =
	"<meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'; script-src 'unsafe-inline' 'wasm-unsafe-eval' blob:; style-src 'unsafe-inline' data:; img-src data: blob:; media-src data: blob:; font-src data:; connect-src 'none'; form-action 'none'; base-uri 'none';\">";

const FONT_ONLY_HOSTS = new Set(["fonts.googleapis.com", "fonts.gstatic.com"]);

const APP_ICON_SVG =
	'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 160 160" width="160" height="160"><rect x="12" y="16" width="136" height="132" rx="28" fill="#1e1b4b" stroke="#6366f1" stroke-width="6"/><rect x="76" y="4" width="8" height="16" rx="4" fill="#6366f1"/><circle cx="80" cy="8" r="7" fill="#fbbf24"/><rect x="28" y="38" width="104" height="58" rx="16" fill="#0f172a" stroke="#312e81" stroke-width="3"/><rect x="46" y="54" width="22" height="26" rx="6" fill="#22d3ee"/><rect x="92" y="54" width="22" height="26" rx="6" fill="#22d3ee"/><rect x="52" y="59" width="6" height="6" rx="2" fill="#f8fafc"/><rect x="98" y="59" width="6" height="6" rx="2" fill="#f8fafc"/><rect x="44" y="110" width="24" height="8" rx="3" fill="#6366f1"/><rect x="52" y="102" width="8" height="24" rx="3" fill="#6366f1"/><circle cx="102" cy="114" r="7" fill="#22d3ee"/><circle cx="120" cy="108" r="7" fill="#fbbf24"/></svg>';

/**
 * Linear O(N) `<head>` injector that skips HTML comments, `<title>`, `<noscript>`, `<template>`, `<script>`, and `<style>`
 * raw/RCDATA bodies so literal `<head>` text inside `<title>My <head> game</title>` can never swallow `OFFLINE_CSP_META`.
 */
function injectIntoHead(html: string, snippet: string): string {
	const lower = html.toLowerCase();
	const n = html.length;
	const RAW_SKIP = ["title", "noscript", "template", "script", "style"];
	let pos = 0;

	while (pos < n) {
		const lt = lower.indexOf("<", pos);
		if (lt < 0) break;
		if (lower.startsWith("<!--", lt)) {
			const endStd = lower.indexOf("-->", lt + 4);
			const endBang = lower.indexOf("--!>", lt + 4);
			const end = endStd >= 0 && (endBang < 0 || endStd <= endBang) ? endStd + 3 : endBang >= 0 ? endBang + 4 : -1;
			if (end < 0) break;
			pos = end;
			continue;
		}
		if (lower.startsWith("<head", lt)) {
			const after = lower.charCodeAt(lt + 5);
			if (after <= 32 || after === 62 || after === 47) {
				const gt = html.indexOf(">", lt + 5);
				if (gt >= 0) {
					return `${html.slice(0, gt + 1)}\n${snippet}${html.slice(gt + 1)}`;
				}
				break;
			}
		}
		// Skip RCDATA/raw elements whose text could contain a literal `<head>` string
		let skippedRaw = false;
		for (const tag of RAW_SKIP) {
			if (lower.startsWith(`<${tag}`, lt)) {
				const after = lower.charCodeAt(lt + 1 + tag.length);
				if (after <= 32 || after === 62 || after === 47) {
					const openEnd = html.indexOf(">", lt + 1 + tag.length);
					if (openEnd < 0) {
						pos = n;
						skippedRaw = true;
						break;
					}
					const closeIdx = lower.indexOf(`</${tag}`, openEnd + 1);
					const closeEnd = closeIdx >= 0 ? html.indexOf(">", closeIdx + 2 + tag.length) : -1;
					pos = closeEnd >= 0 ? closeEnd + 1 : n;
					skippedRaw = true;
					break;
				}
			}
		}
		if (skippedRaw) continue;
		if (lower.startsWith("<body", lt)) {
			const after = lower.charCodeAt(lt + 5);
			if (after <= 32 || after === 62 || after === 47) break;
		}
		pos = lt + 1;
	}

	const doctype = /^\s*<!doctype\b[^>]{0,256}>/i.exec(html);
	if (doctype) {
		const insertAt = doctype[0].length;
		return `${html.slice(0, insertAt)}\n<head>\n${snippet}\n</head>${html.slice(insertAt)}`;
	}
	return `<!DOCTYPE html>\n<head>\n${snippet}\n</head>\n${html}`;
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

async function gamePage(request: HttpRequest, ctx: Ctx): Promise<HttpResponse> {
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
		if (forgeHashes.size >= 32) break;
	}
	for (const hash of forgeHashes) {
		const b64 = await store.getForgedPng({ hash }, ctx);
		if (b64 !== null) {
			forgeDataMap[`${FORGE_PATH}/pf-${hash}.png`] = `data:image/png;base64,${b64}`;
		}
	}
	const forgeRuntimeScriptRe = new RegExp(
		`<script\\b[^>]*\\bsrc=["'](?:https?:\\/\\/[^"'\\s]+)?${escapeRegExp(FORGE_PATH)}\\/pixel-forge\\.min\\.js(?:\\?[^"']*)?["'][^>]*>\\s*<\\/script>`,
		"gi",
	);
	if (forgeRuntimeScriptRe.test(liveHtml)) {
		forgeRuntimeScriptRe.lastIndex = 0;
		const safeRuntimeJs = buildPixelForgeRuntimeJs().replaceAll("</script", "<\\/script");
		liveHtml = liveHtml.replace(forgeRuntimeScriptRe, () => `<script>${safeRuntimeJs}</script>`);
	}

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
async function exportGamePage(request: HttpRequest, ctx: Ctx): Promise<HttpResponse> {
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
		outHtml = outHtml.replace(
			/(<title(?:\s[^>]*)?>)[\s\S]*?(?:<\/title>)/i,
			(_m, openTag: string) => `${openTag}${safeTitleHtml}</title>`,
		);
		if (page.title && page.title !== rawRename) {
			const escapedOld = escapeHtmlText(page.title);
			const patterns = escapedOld === page.title ? [page.title] : [escapedOld, page.title];
			const titleRe = new RegExp(patterns.map(escapeRegExp).join("|"), "g");
			outHtml = outHtml.replace(
				/(<h1(?:\s[^>]*)?>)([\s\S]*?)(<\/h1>)/gi,
				(_m, openTag: string, inner: string, closeTag: string) =>
					`${openTag}${inner.replace(titleRe, () => safeTitleHtml)}${closeTag}`,
			);
		}
	}

	outHtml = outHtml.replaceAll(`${request.origin}${FORGE_PATH}`, FORGE_PATH);
	outHtml = outHtml.replaceAll(`${request.origin}/`, "/");
	const rawExtRoot = externalAssetRootFromApi(studioSettings.sidecars.assetApiUrl);
	const extRoot = rawExtRoot ? ((await resolveSafeOutboundUrl(rawExtRoot)) ?? "") : "";
	if (studioSettings.sidecars.assetBaseUrl) {
		const base = studioSettings.sidecars.assetBaseUrl.replace(/\/+$/, "");
		outHtml = outHtml.replaceAll(`${request.origin}${base}`, "./assets");
		// Anchor to attribute/delimiter boundaries so external URLs like https://cdn.example/assets/... stay intact.
		const bareBaseRe = new RegExp(`(?<=["'\`(=\\s])${escapeRegExp(base)}(?=/|["'\`\\s)])`, "g");
		outHtml = outHtml.replace(bareBaseRe, "./assets");
	}
	if (rawExtRoot) outHtml = outHtml.replaceAll(rawExtRoot, "./assets");

	outHtml = outHtml.replace(/<meta\b[^>]{0,2048}>/gi, (tag) =>
		/\bhttp-equiv\s*=\s*["']?(?:Content-Security-Policy|refresh)\b/i.test(tag) ? "" : tag,
	);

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

	// Inline built-in pixel-forge.min.js if referenced
	const forgeJsRe = new RegExp(
		`<script[^>]+src=["'][^"']*${escapeRegExp(FORGE_PATH)}/pixel-forge\\.min\\.js["'][^>]*>\\s*</script>`,
		"gi",
	);
	if (forgeJsRe.test(outHtml)) {
		const safeRuntime = buildPixelForgeRuntimeJs().replace(/<\/script/gi, "<\\/script");
		outHtml = outHtml.replace(forgeJsRe, () => `<script>${safeRuntime}</script>`);
	}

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
					const jsText = buf.toString("utf8").replace(/<\/script/gi, "<\\/script");
					const enc = encodeURI(rel);
					for (const variant of new Set([
						`./assets/${rel}`,
						`./assets/${enc}`,
						`assets/${rel}`,
						`assets/${enc}`,
						`/assets/${rel}`,
						`/assets/${enc}`,
					])) {
						const re = new RegExp(
							`<script[^>]{0,512}src=["']${escapeRegExp(variant)}["'][^>]{0,512}>\\s*</script>`,
							"gi",
						);
						const matches = outHtml.match(re);
						if (!matches) continue;
						const projected =
							Buffer.byteLength(outHtml, "utf8") + matches.length * Buffer.byteLength(jsText, "utf8");
						if (projected > MAX_EXPORT_HTML_BYTES) {
							exportOverflowed = true;
							break;
						}
						outHtml = outHtml.replace(re, () => `<script>${jsText}</script>`);
					}
					if (exportOverflowed) break;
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

	// Final privacy guard on the assembled output (base64 data URIs are stripped inside scanPrivacyLeaks)
	if (studioSettings.strictPrivacyFilter) {
		const finalLeaks = scanPrivacyLeaks(outHtml, exportBlocklist);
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
