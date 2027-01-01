// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Marsmensch <928334+Marsmensch@users.noreply.github.com>
// Security, HTTP, external-assets, privacy, and O(N) DoS regression tests covering:
// - Prologue-anchored `injectIntoHead` (div/script/textarea/NBSP before `<head>`, quote-aware `findTagEnd`)
// - `prepareExportHtml` offline CSP injection & fail-closed sandbox guard
// - `injectDownloadButton` outside `<script>`/`<style>`/`<textarea>` raw spans
// - Linear O(N) performance at 120 KB+ across `<script>`, `<title>`, `<h1>`, `<meta>`, and head injection
// - `isSafeAssetBaseUrl`, IPv4/IPv6 SSRF blocks, `safeLookup`, and `safeOutboundRequest` (`agent: false`)
// - `scanPrivacyLeaks` (`redactTerms`, CamelCase/compound names, escapes, `data:application/*`, PNG `tEXt`/`iTXt`)
// - `detectGameplayFairnessFindings` & `analyzeGameHtml` (comment/string stripping, `matchAll`, `GameKit.createLoop`, UTF-8 sizeKb)
// - `searchExternalAssets` cap/concurrency/2:1-bg guard/`/assets/gen/` normalization against a local HTTP server
// - `serveHttpRoutes` live `gamePage` (>32 forged PNGs, static img/CSS inlining) & `exportGamePage` (`/` guard, JS `<!--` escape)
// - `scripts/check-privacy-hygiene.mjs` broadened patterns, legacy table discovery, and fail-closed explicit DB open

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT as context, type SessionId, until, Workspace, withTicks } from "@earendil-works/pi-roam/v1";
import { OneThing, type ServerRuntime } from "@earendil-works/pi-roam/v1/server";
import { kindServer, within } from "@earendil-works/pi-roam/v1/testing";
import {
	analyzeGameHtml,
	detectGameplayFairnessFindings,
	findTagEnd,
	forEachMetaTag,
	injectDownloadButton,
	injectIntoHead,
	isBlockedIpAddress,
	isSafeAssetBaseUrl,
	matchesSandboxTrap,
	OFFLINE_CSP_META,
	prepareExportHtml,
	SANDBOX_TRAPS,
	scanPrivacyLeaks,
	stripCspAndRefreshMeta,
	stripMetadataForExport,
	validateOutboundServiceUrl,
} from "../audit.ts";
import { defaultStudioSettings, FORGE_PATH, type RobotId, RobotKind, type StudioId, StudioKind } from "../contract.ts";
import { arcadePlugin } from "../plugin.ts";
import { sanitizeAssetItem, searchExternalAssets } from "../server/external-assets.ts";
import {
	dynamicManifestRoute,
	escapeInlineJs,
	exportGamePage,
	gamePage,
	relayScriptFor,
	replaceElementInner,
	replaceExternalScriptTags,
} from "../server/http-routes.ts";
import { safeLookup, safeOutboundRequest } from "../server/http-utils.ts";
import arcadeServer from "../server.ts";
import { ArcadeStore } from "../store.ts";

const ROOT = fileURLToPath(new URL("../", import.meta.url));

/** Builds a minimal valid PNG buffer with optional `tEXt` / `iTXt` metadata chunks. */
function makeTestPng(
	width: number,
	height: number,
	extraChunks: readonly { type: string; data: Buffer }[] = [],
): Buffer {
	const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
	const chunk = (type: string, data: Buffer) => {
		const len = Buffer.alloc(4);
		len.writeUInt32BE(data.byteLength, 0);
		const tag = Buffer.from(type, "ascii");
		const crc = Buffer.alloc(4); // CRC not needed for IHDR/text metadata scanners
		return Buffer.concat([len, tag, data, crc]);
	};
	const ihdr = Buffer.alloc(13);
	ihdr.writeUInt32BE(width, 0);
	ihdr.writeUInt32BE(height, 4);
	ihdr[8] = 8; // bit depth
	ihdr[9] = 6; // RGBA
	return Buffer.concat([
		sig,
		chunk("IHDR", ihdr),
		...extraChunks.map((c) => chunk(c.type, c.data)),
		chunk("IEND", Buffer.alloc(0)),
	]);
}

describe("prologue-anchored injectIntoHead, findTagEnd & prepareExportHtml", () => {
	it("anchors injectIntoHead strictly to the HTML prologue so div/script/textarea/NBSP before <head> cannot bypass CSP", () => {
		const marker = OFFLINE_CSP_META;

		// 1. <div> before <head>
		const divBefore = "<!DOCTYPE html><html><div>hi</div><head><title>x</title></head><body></body></html>";
		const divOut = injectIntoHead(divBefore, marker);
		assert.ok(divOut.indexOf(marker) > 0, "CSP must be injected");
		assert.ok(divOut.indexOf(marker) < divOut.indexOf("<div>hi</div>"), "CSP must appear BEFORE leading <div>");

		// 2. <script> before <head>
		const scriptBefore = "<!DOCTYPE html><html><script>window.x=1;</script><head></head></html>";
		const scriptOut = injectIntoHead(scriptBefore, marker);
		assert.ok(
			scriptOut.indexOf(marker) < scriptOut.indexOf("<script>window.x=1;"),
			"CSP must precede leading <script>",
		);

		// 3. <textarea><head></textarea>
		const textareaBefore = "<!DOCTYPE html><html><textarea><head></textarea><body></body></html>";
		const taOut = injectIntoHead(textareaBefore, marker);
		assert.ok(taOut.indexOf(marker) < taOut.indexOf("<textarea>"), "CSP must not land inside <textarea>");

		// 4. Non-ASCII space (NBSP) before <head> implicitly enters <body> per HTML5 — must insert <head> BEFORE NBSP!
		const nbspBefore = "<!DOCTYPE html><html>\u00a0<head></head></html>";
		const nbspOut = injectIntoHead(nbspBefore, marker);
		assert.ok(nbspOut.indexOf(marker) < nbspOut.indexOf("\u00a0"), "CSP must precede leading NBSP");

		// 5. Valid prologue with BOM, comments (incl. <!--> and --!>), doctype, and quoted `>` in <html>/<head>
		const validPrologue =
			'\ufeff<!-- c1 --><!--><!doctype html><!-- c2 --!><html lang="en" data-a=">"><head data-b=">"><title>OK</title></head><body></body></html>';
		const validOut = injectIntoHead(validPrologue, marker);
		assert.ok(validOut.startsWith("\ufeff"));
		assert.ok(validOut.includes(`<head data-b=">">\n${marker}<title>OK</title>`));
	});

	it("injects OFFLINE_CSP_META and fails closed on sandbox traps in prepareExportHtml", () => {
		const settings = defaultStudioSettings();
		const cleanDivBeforeHead =
			"<!DOCTYPE html><html><div>Banner</div><head><title>Hop</title></head><body><canvas id='c'></canvas><script>requestAnimationFrame(()=>{});</script></body></html>";
		const okRes = prepareExportHtml(cleanDivBeforeHead, "Hop", settings, [], "en");
		assert.equal(okRes.ok, true);
		assert.ok(okRes.html.includes(OFFLINE_CSP_META));
		assert.ok(okRes.html.indexOf(OFFLINE_CSP_META) < okRes.html.indexOf("<div>Banner</div>"));

		// Sandbox traps fail closed in prepareExportHtml: fetch(), localStorage, eval(), <iframe>
		const fetchTrap =
			"<!DOCTYPE html><html><head></head><body><script>fetch('https://example.com');requestAnimationFrame(()=>{});</script></body></html>";
		const blockedFetch = prepareExportHtml(fetchTrap, "Bad", settings, [], "en");
		assert.equal(blockedFetch.ok, false);
		assert.equal(blockedFetch.html, "");

		const iframeTrap =
			'<!DOCTYPE html><html><head></head><body><iframe src="https://evil.test"></iframe><script>requestAnimationFrame(()=>{});</script></body></html>';
		const blockedIframe = prepareExportHtml(iframeTrap, "BadFrame", settings, [], "en");
		assert.equal(blockedIframe.ok, false);
		assert.equal(blockedIframe.html, "");

		// Quoted `>` and >2048-byte padded <meta http-equiv="refresh"> are caught by analyzeGameHtml AND stripped by prepareExportHtml!
		const quotedMetaRefresh =
			'<!DOCTYPE html><html><head><meta data-x=">" http-equiv="refresh" content="0;url=https://evil.test"></head><body><script>requestAnimationFrame(()=>{});</script></body></html>';
		assert.ok(
			analyzeGameHtml(quotedMetaRefresh, settings).findings.some((f) => f.includes("refresh")),
			"analyzeGameHtml must catch quoted > in <meta http-equiv='refresh'>",
		);
		const sanitizedMeta = prepareExportHtml(quotedMetaRefresh, "SanitizedMeta", settings, [], "en");
		assert.equal(sanitizedMeta.ok, true);
		assert.ok(!sanitizedMeta.html.includes("refresh"));

		const paddedMeta = `<!DOCTYPE html><html><head><meta data-pad="${"a".repeat(2500)}" http-equiv="refresh" content="0;url=https://evil.test"></head><body><script>requestAnimationFrame(()=>{});</script></body></html>`;
		assert.ok(
			analyzeGameHtml(paddedMeta, settings).findings.some((f) => f.includes("refresh")),
			"analyzeGameHtml must catch >2048-byte <meta http-equiv='refresh'>",
		);
		const sanitizedPadded = prepareExportHtml(paddedMeta, "Padded", settings, [], "en");
		assert.equal(sanitizedPadded.ok, true);
		assert.ok(!sanitizedPadded.html.includes("refresh"));

		// Commented/string-only sandbox words & `<object` JS comparison do NOT false-positive
		const safeMentions = `<!DOCTYPE html><html><head><title>Safe</title></head><body><canvas id="c"></canvas><script>
			// no localStorage here
			const tip = "Play fetch(now) with friends!";
			const object = { x: 10 };
			if (5 < object.x) { GameKit.createLoop(() => {}); }
			void tip;
		</script></body></html>`;
		const safeRes = prepareExportHtml(safeMentions, "Safe", settings, [], "en");
		assert.equal(safeRes.ok, true);
		assert.deepEqual(safeRes.findings, []);
	});

	it("places Download button strictly outside <script>/<style>/<textarea> raw spans", () => {
		const fakeBodyInScript =
			'<!DOCTYPE html><html><body><script>const html = "</body>";</script><textarea></body></textarea></body></html>';
		const res = injectDownloadButton(fakeBodyInScript, "my-game.html", "en");
		assert.equal(res.injected, true);
		const btnIdx = res.html.indexOf("data-arcade-download-game");
		assert.ok(
			btnIdx > res.html.indexOf("</textarea>"),
			"Button must be injected after raw spans, before real </body>",
		);
		assert.ok(btnIdx < res.html.lastIndexOf("</body>"));

		// When the ONLY </body> is inside <script>, append outside <script> instead of breaking JS!
		const onlyFakeBody = '<!DOCTYPE html><html><body><script>const s = "</body>";</script></html>';
		const res2 = injectDownloadButton(onlyFakeBody, "my-game.html", "en");
		assert.ok(res2.html.indexOf("data-arcade-download-game") > res2.html.indexOf("</script>"));
	});

	it("parses quote-aware tags cleanly with findTagEnd, forEachMetaTag, stripMetadataForExport & stripCspAndRefreshMeta", () => {
		const tag = '<meta data-a="x>y" data-b=\'p>q\' http-equiv="refresh" content="0;url=https://evil.test">';
		assert.equal(findTagEnd(tag, 0), tag.length - 1);
		assert.equal(findTagEnd("<meta name=o'reilly content='ok'>", 0), 32);

		const found: string[] = [];
		forEachMetaTag(
			`<html><head>${tag}<meta/http-equiv="Content-Security-Policy" content="default-src *"></head><script>const m = '<meta http-equiv="refresh">';</script></html>`,
			(t) => {
				found.push(t);
				return false;
			},
		);
		assert.equal(found.length, 2);
		assert.equal(found[0], tag);

		const stripped = stripCspAndRefreshMeta(
			`<html><head>${tag}<meta/http-equiv="Content-Security-Policy" content="default-src *"><meta charset="utf-8"></head></html>`,
		);
		assert.ok(!stripped.includes("refresh"));
		assert.ok(!stripped.includes("Content-Security-Policy"));
		assert.ok(stripped.includes('<meta charset="utf-8">'));

		const metaCleaned = stripMetadataForExport(
			`<html><head><!-- c --><!--><meta data-x=">" name="author" content="me"></head><script>const s = "<!-- keep -->";</script></html>`,
		);
		assert.ok(!metaCleaned.includes("author"));
		assert.ok(metaCleaned.includes("<!-- keep -->"));
	});
});

describe("linear O(N) DoS resistance at 120 KB+", () => {
	it("stays linear O(N) on 120 KB+ adversarial <script>, <title>, <h1>, <meta>, and injectIntoHead payloads", () => {
		const evilScriptOpen = "<script ".repeat(20_000); // 160 KB
		const evilScriptSrc = '<script src="a">'.repeat(10_000); // 160 KB
		const evilTitle = "<title ".repeat(20_000); // 140 KB
		const evilH1 = "<h1 ".repeat(35_000); // 140 KB
		const evilMeta = "<meta ".repeat(25_000); // 150 KB
		const evilMetaQuoted = '<meta data-x=">'.repeat(10_000); // 150 KB
		const bigBody = `<!doctype html><html>${" ".repeat(150_000)}<div>hi</div></html>`;

		const t0 = performance.now();
		replaceExternalScriptTags(
			evilScriptOpen,
			() => true,
			() => "<script></script>",
		);
		replaceExternalScriptTags(
			evilScriptSrc,
			() => true,
			() => "<script></script>",
		);
		replaceElementInner(evilTitle, "title", false, () => "New");
		replaceElementInner(evilH1, "h1", true, () => "New");
		stripCspAndRefreshMeta(evilMeta);
		stripCspAndRefreshMeta(evilMetaQuoted);
		injectIntoHead(bigBody, OFFLINE_CSP_META);
		const elapsedMs = performance.now() - t0;
		assert.ok(elapsedMs < 1500, `Expected linear O(N) processing (<1500ms), got ${elapsedMs.toFixed(1)}ms`);
	});
});

describe("SSRF ranges, assetBaseUrl validation & privacy hardening", () => {
	it("rejects root '/' in isSafeAssetBaseUrl and blocks broad NAT64, fec0, multicast, broadcast & cloud metadata hosts", () => {
		assert.equal(isSafeAssetBaseUrl("/"), false);
		assert.equal(isSafeAssetBaseUrl("///"), false);
		assert.equal(isSafeAssetBaseUrl("//evil.example/assets"), false);
		assert.equal(isSafeAssetBaseUrl("/assets/"), false);
		assert.equal(isSafeAssetBaseUrl("/assets"), true);
		assert.equal(isSafeAssetBaseUrl("/assets/v2"), true);
		assert.equal(isSafeAssetBaseUrl(""), true);

		// IPv6 local-use NAT64 64:ff9b:1::/48 broadly, site-local fec0::/10, multicast ff00::/8
		assert.equal(isBlockedIpAddress("64:ff9b:1::1"), true);
		assert.equal(isBlockedIpAddress("64:ff9b:1:abcd::1234"), true);
		assert.equal(isBlockedIpAddress("fec0::1"), true);
		assert.equal(isBlockedIpAddress("ff02::1"), true);
		// IPv4 multicast 224.0.0.0/4 and broadcast 255.255.255.255
		assert.equal(isBlockedIpAddress("224.0.0.1"), true);
		assert.equal(isBlockedIpAddress("239.255.255.250"), true);
		assert.equal(isBlockedIpAddress("255.255.255.255"), true);
		// Allowed local & public IPs
		assert.equal(isBlockedIpAddress("127.0.0.1"), false);
		assert.equal(isBlockedIpAddress("93.184.216.34"), false);

		// Cloud metadata hostnames & subdomains
		assert.equal(validateOutboundServiceUrl("http://sub.metadata.google.internal/"), null);
		assert.equal(validateOutboundServiceUrl("http://instance-data.ec2.internal/"), null);
		assert.equal(validateOutboundServiceUrl("http://foo.instance-data.ec2.internal./"), null);
	});

	it("redacts matched blocklist terms with redactTerms, catches obfuscations, data:application/*, PNG text chunks & infra leaks", () => {
		// 1. redactTerms masks matched blocklist terms in scanPrivacyLeaks, analyzeGameHtml & prepareExportHtml
		const secret = "ZephiraKid";
		const unredacted = scanPrivacyLeaks(`<p>Made for ${secret}</p>`, [secret]);
		assert.ok(unredacted.some((l) => l.includes(secret)));
		const redacted = scanPrivacyLeaks(`<p>Made for ${secret}</p>`, [secret], { redactTerms: true });
		assert.equal(redacted.length, 1);
		assert.ok(redacted[0]!.includes("redacted"));
		assert.ok(!redacted[0]!.includes(secret), "redactTerms must never echo matched blocklist terms");

		const auditRes = analyzeGameHtml(
			`<!doctype html><html><body><p>${secret}</p><script>requestAnimationFrame(()=>{})</script></body></html>`,
			defaultStudioSettings(),
			[secret],
			{ redactTerms: true },
		);
		assert.equal(auditRes.passed, false);
		assert.ok(auditRes.privacyLeaks.every((l) => !l.includes(secret)));
		assert.ok(auditRes.findings.every((f) => !f.includes(secret)));

		const prepRes = prepareExportHtml(
			`<!doctype html><html><body><p>${secret}</p><script>requestAnimationFrame(()=>{})</script></body></html>`,
			"star-hop",
			defaultStudioSettings(),
			[secret],
			"en",
			{ redactTerms: true },
		);
		assert.equal(prepRes.ok, false);
		assert.ok(prepRes.privacyLeaks.every((l) => !l.includes(secret)));

		// 2. Compound/CamelCase names without false positives on ordinary English/HTML words
		assert.ok(scanPrivacyLeaks("<h1>AdaGame</h1>", ["Ada"]).length > 0);
		assert.ok(scanPrivacyLeaks("<h1>SuperAda</h1>", ["Ada"]).length > 0);
		assert.ok(scanPrivacyLeaks("<h1>Ada2026</h1>", ["Ada"]).length > 0);
		assert.ok(scanPrivacyLeaks("<h1>ZephiraKidGame</h1>", [secret]).length > 0);
		assert.ok(scanPrivacyLeaks("<h1>superzephirakidworld</h1>", [secret]).length > 0);
		assert.deepEqual(scanPrivacyLeaks("<strong>metadata CanvasAdapter CHANGELOG</strong>", ["Ada", "Rong"]), []);

		// 3. &zwnj;, &zwj;, U+034F, BiDi Cf, percent + JS escape iterative decoding
		assert.ok(scanPrivacyLeaks("<p>A&zwnj;d&zwj;a</p>", ["Ada"]).length > 0);
		assert.ok(scanPrivacyLeaks("<p>A\u034fd\u202ea</p>", ["Ada"]).length > 0);
		assert.ok(scanPrivacyLeaks("<p>%5Cu0041da</p>", ["Ada"]).length > 0);
		assert.ok(scanPrivacyLeaks("<p>%2541da</p>", ["Ada"]).length > 0);

		// 4. data:application/{javascript,json,xml} & quoted params
		const jsB64 = Buffer.from(`const who = "${secret}";`).toString("base64");
		assert.ok(
			scanPrivacyLeaks(`<script src='data:application/javascript;charset="utf-8";base64,${jsB64}'></script>`, [
				secret,
			]).length > 0,
		);
		const jsonB64 = Buffer.from(JSON.stringify({ player: secret })).toString("base64");
		assert.ok(scanPrivacyLeaks(`data:application/json;base64,${jsonB64}`, [secret]).length > 0);

		// 5. PNG tEXt and iTXt metadata chunk inspection vs clean PNG
		const cleanPngB64 = makeTestPng(16, 16).toString("base64");
		assert.deepEqual(scanPrivacyLeaks(`<img src="data:image/png;base64,${cleanPngB64}">`, [secret]), []);
		const textChunkPng = makeTestPng(16, 16, [{ type: "tEXt", data: Buffer.from(`Author\0${secret}`, "latin1") }]);
		assert.ok(
			scanPrivacyLeaks(`<img src="data:image/png;base64,${textChunkPng.toString("base64")}">`, [secret]).length > 0,
		);
		const itxtChunkPng = makeTestPng(16, 16, [
			{ type: "iTXt", data: Buffer.from(`Comment\0\0\0en\0\0Made by ${secret}`, "utf8") },
		]);
		assert.ok(
			scanPrivacyLeaks(`<img src="data:image/png;base64,${itxtChunkPng.toString("base64")}">`, [secret]).length > 0,
		);

		// 6. Broadened infra patterns: custom *.ts.net, Tailscale IPv6 ULA, Windows home path, localhost / 127.0.0.1
		const customTs = ["https://srv", "acme", "ts", "net"].join(".");
		const tsIpv6 = ["fd7a", "115c", "a1e0", "1::1"].join(":");
		const winPath = ["C:", "Users", "gamer", "game.html"].join("\\");
		const loopHost = ["http://", "local", "host:8012"].join("");
		const loopIp = ["127", "0", "0", "1"].join(".");
		assert.ok(scanPrivacyLeaks(customTs, []).some((l) => l.includes("Tailscale")));
		assert.ok(scanPrivacyLeaks(tsIpv6, []).some((l) => l.includes("Tailscale")));
		assert.ok(scanPrivacyLeaks(winPath, []).some((l) => l.includes("filesystem path")));
		assert.ok(scanPrivacyLeaks(loopHost, []).some((l) => l.includes("localhost")));
		assert.ok(scanPrivacyLeaks(loopIp, []).some((l) => l.includes("localhost")));
	});

	it("improves gameplay fairness precision, GameKit.createLoop recognition, and UTF-8 sizeKb calculation", () => {
		// Comment cannot hide ammo softlock; matchAll catches 2nd ammo variable (`bombs`) and 2nd array (`projectiles`)
		const sneakySoftlock = `<!doctype html><html><body><canvas id="c"></canvas><script>
			let floorY = 560;
			let bullets = 5, bombs = 3;
			const particles = [], projectiles = [];
			function fire() {
				bullets--; bullets += 1; // respawn
				bombs--;
				particles.push({ x: 1 });
				particles.splice(0, 1);
				projectiles.push({ x: 2 });
			}
			GameKit.createLoop(fire);
		</script></body></html>`;
		const fairFindings = detectGameplayFairnessFindings(sneakySoftlock);
		assert.ok(
			fairFindings.some((f) => f.includes('"bombs"')),
			"2nd ammo var without refill must be flagged",
		);
		assert.ok(!fairFindings.some((f) => f.includes('"bullets"')), "bullets refilled via += must pass");
		assert.ok(
			fairFindings.some((f) => f.includes("FLOOR_Y")),
			"camelCase floorY >= 500 must be flagged",
		);
		assert.ok(
			fairFindings.some((f) => f.includes('"projectiles"')),
			"2nd unbounded array must be flagged",
		);

		// Fair game using GameKit.createLoop, invincibleTimer, virtual-scaled GROUND_Y, and qualified state.particles.filter
		const cleanGameKit = `<!doctype html><html><head><style>canvas{width:100%;max-height:100vh;object-fit:contain}</style></head><body><canvas width="960" height="600"></canvas><script>
			const GROUND_Y = 520;
			const state = { particles: [], hp: 3, invincibleTimer: 0 };
			const enemies = [];
			let arrows = 5;
			function tick() {
				arrows--; arrows++;
				state.particles.push({ life: 1 });
				state.particles = state.particles.filter((p) => p.life > 0);
				if (state.invincibleTimer <= 0) { player.hp -= 1; state.invincibleTimer = 1.2; }
			}
			GameKit.createLoop(tick);
		</script></body></html>`;
		const res = analyzeGameHtml(cleanGameKit, defaultStudioSettings(), []);
		assert.deepEqual(res.findings, []);
		assert.equal(res.grade, "A");

		// UTF-8 byte length calculation (Japanese 3-byte chars -> ~3x larger byte size than UTF-16 code units!)
		const jaHtml = `<!doctype html><html><body><p>${"あ".repeat(2000)}</p><script>requestAnimationFrame(()=>{});</script></body></html>`;
		const jaAudit = analyzeGameHtml(jaHtml, defaultStudioSettings(), []);
		assert.ok(
			jaAudit.sizeKb >= 6,
			`Expected UTF-8 sizeKb >= 6 for 2000 3-byte Japanese chars, got ${jaAudit.sizeKb}`,
		);

		// SANDBOX_TRAPS HTML tag check skips <script>
		const objectTrap = SANDBOX_TRAPS.find((t) => t.msg.includes("<iframe>"))!;
		assert.equal(matchesSandboxTrap(objectTrap, "<script>if (x < object.x) {}</script>"), false);
		assert.equal(matchesSandboxTrap(objectTrap, '<body><iframe src="https://x"></iframe></body>'), true);
	});
});

describe("safeOutboundRequest, safeLookup & searchExternalAssets against local http.createServer", () => {
	it("enforces agent:false, redirect rejection, maxBytes, prefixOnly, and safeLookup SSRF blocks", async () => {
		const seenConnections: string[] = [];
		const server = http.createServer((req, res) => {
			seenConnections.push(String(req.headers.connection ?? ""));
			if (req.url === "/ok") {
				res.writeHead(200, { "Content-Type": "application/json" });
				res.end(JSON.stringify({ hello: "world" }));
				return;
			}
			if (req.url === "/redirect") {
				res.writeHead(302, { Location: "/ok" });
				res.end();
				return;
			}
			if (req.url === "/big") {
				res.writeHead(200, { "Content-Type": "application/octet-stream" });
				res.end(Buffer.alloc(1024, 0x41));
				return;
			}
			res.writeHead(404);
			res.end();
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		const { port } = server.address() as AddressInfo;
		const base = `http://127.0.0.1:${port}`;
		try {
			const ok = await safeOutboundRequest(`${base}/ok`, { timeoutMs: 3000, maxBytes: 4096 });
			assert.ok(ok?.ok);
			assert.equal(ok.status, 200);
			assert.deepEqual(JSON.parse(ok.body.toString("utf8")), { hello: "world" });
			assert.equal(seenConnections[0]?.toLowerCase(), "close", "agent: false must disable keep-alive pooling");

			// 3xx redirect must fail closed
			const redir = await safeOutboundRequest(`${base}/redirect`, { timeoutMs: 3000 });
			assert.equal(redir, null);

			// Exceeding maxBytes fails without prefixOnly, truncates cleanly with prefixOnly
			const tooBig = await safeOutboundRequest(`${base}/big`, { maxBytes: 64, timeoutMs: 3000 });
			assert.equal(tooBig, null);
			const pref = await safeOutboundRequest(`${base}/big`, { maxBytes: 64, prefixOnly: true, timeoutMs: 3000 });
			assert.ok(pref?.ok);
			assert.equal(pref.body.byteLength, 64);

			// Exported safeLookup allows 127.0.0.1 and blocks SSRF IP literals
			const allowedAddr = await new Promise<string>((resolve, reject) => {
				safeLookup("127.0.0.1", {}, (err, addr) => (err ? reject(err) : resolve(String(addr))));
			});
			assert.equal(allowedAddr, "127.0.0.1");

			await assert.rejects(
				new Promise((resolve, reject) => {
					safeLookup("169.254.169.254", {}, (err, addr) => (err ? reject(err) : resolve(addr)));
				}),
				/Blocked outbound IP/i,
			);
			await assert.rejects(
				new Promise((resolve, reject) => {
					safeLookup("224.0.0.1", {}, (err, addr) => (err ? reject(err) : resolve(addr)));
				}),
				/Blocked outbound IP/i,
			);
		} finally {
			await new Promise<void>((resolve) => server.close(() => resolve()));
		}
	});

	it("caps searchExternalAssets at 60 items, batches probes with concurrency <= 8, protects 2:1 backgrounds & normalizes /assets/gen/", async () => {
		const bgPng = makeTestPng(1024, 512);
		const stripPng = makeTestPng(256, 64);
		let inFlight = 0;
		let peakInFlight = 0;
		let probeRequests = 0;

		const server = http.createServer((req, res) => {
			if (req.url?.startsWith("/api/search")) {
				const items = Array.from({ length: 90 }, (_, idx) => {
					if (idx === 0) {
						return { kind: "image", pack: "bg", name: "bg-forest", url: "/assets/packs/theme/bg-forest.png" };
					}
					if (idx === 1) {
						return { kind: "image", pack: "bg", name: "panorama", url: "/assets/packs/theme/panorama.png" };
					}
					if (idx === 2) {
						return { kind: "image", pack: "hero", name: "knight", url: "/assets/packs/hero/knight-walk.png" };
					}
					return { kind: "image", pack: "hero", name: `item-${idx}`, url: `/assets/gen/item-${idx}.png` };
				});
				res.writeHead(200, { "Content-Type": "application/json" });
				res.end(JSON.stringify({ count: items.length, items }));
				return;
			}
			if (req.url?.endsWith(".png")) {
				probeRequests++;
				inFlight++;
				if (inFlight > peakInFlight) peakInFlight = inFlight;
				const buf = req.url.includes("bg-forest") || req.url.includes("panorama") ? bgPng : stripPng;
				setTimeout(() => {
					inFlight--;
					res.writeHead(200, { "Content-Type": "image/png" });
					res.end(buf.subarray(0, 32));
				}, 10);
				return;
			}
			res.writeHead(404);
			res.end();
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		const { port } = server.address() as AddressInfo;
		try {
			// Requesting limit: 200 must still cap returned items to 60 and keep concurrent PNG probes <= 8
			const capped = await searchExternalAssets(`http://127.0.0.1:${port}/api`, { query: "hero", limit: 200 });
			assert.equal(capped.items.length, 60);
			assert.ok(probeRequests > 0 && probeRequests <= 60);
			assert.ok(peakInFlight <= 8, `Expected probe concurrency <= 8, observed ${peakInFlight}`);

			// 2:1 bg-* and h >= 256 backgrounds must NOT be mislabeled as 2-frame horizontal strips
			assert.equal(capped.items[0]!.size, "1024x512");
			assert.equal(capped.items[1]!.size, "1024x512");
			// 256x64 sprite strip IS labeled as 4-frame horizontal strip
			assert.ok(capped.items[2]!.size?.includes("4-frame horizontal strip"));

			// Explicit smaller limit (< 60) is respected
			const small = await searchExternalAssets(`http://127.0.0.1:${port}/api`, { query: "hero", limit: 5 });
			assert.equal(small.items.length, 5);

			// normalizeCatalogUrl strips hostnames from BOTH /assets/packs/... and /assets/gen/...
			const genItem = sanitizeAssetItem({
				kind: "image",
				pack: "gen",
				name: "slime",
				url: "https://sidecar.example/assets/gen/slime_16.png",
			});
			assert.equal(genItem?.url, "/assets/gen/slime_16.png");
		} finally {
			await new Promise<void>((resolve) => server.close(() => resolve()));
		}
	});
});

describe("http-routes.ts live & export handlers", () => {
	it("inlines >32 forged PNGs + static img/CSS in gamePage and escapes <!-- + guards '/' in exportGamePage", async () => {
		// 1. Direct O(N) tag helper checks
		const jsReplaced = replaceExternalScriptTags(
			'<html><head><script title="a>b" src="/x/arcade.gamelab/forge/pixel-forge.min.js?v=2"></script><script data-src="/x/arcade.gamelab/forge/pixel-forge.min.js">keep()</script></head></html>',
			(src) => src.includes("pixel-forge.min.js"),
			() => "<script>/*inlined*/</script>",
		);
		assert.equal(jsReplaced.replaced, 1);
		assert.ok(jsReplaced.html.includes("<script>/*inlined*/</script>"));
		assert.ok(jsReplaced.html.includes("keep()"), "data-src must not be confused with src");

		const renamed = replaceElementInner(
			'<html><head><title data-x=">">Old</title></head><body><h1>Old</h1><script>const x = "<h1>Old</h1>";</script></body></html>',
			"h1",
			true,
			(inner) => inner.replace("Old", "New"),
		);
		assert.ok(renamed.includes("<h1>New</h1>"));
		assert.ok(renamed.includes('const x = "<h1>Old</h1>";'), "Must not touch <h1> inside <script>");

		// H2: Opening tags skipped quote-aware in replaceExternalScriptTags & replaceElementInner
		const attrScriptHtml = `<div title="<script src='/x/arcade.gamelab/forge/pixel-forge.min.js'></script>">ok</div>`;
		const attrScriptRes = replaceExternalScriptTags(
			attrScriptHtml,
			(src) => src.includes("pixel-forge.min.js"),
			() => '<script>window.X="1";</script>',
		);
		assert.equal(attrScriptRes.replaced, 0, "Must not rewrite <script> inside an attribute value");
		assert.equal(attrScriptRes.html, attrScriptHtml);

		const attrCommentH1 = `<div title="<!--"><h1>Old</h1></div><div title="<title>Fake</title>"><title>Old</title></div>`;
		assert.equal(
			replaceElementInner(attrCommentH1, "h1", true, () => "New"),
			`<div title="<!--"><h1>New</h1></div><div title="<title>Fake</title>"><title>Old</title></div>`,
		);
		assert.equal(
			replaceElementInner(attrCommentH1, "title", false, () => "New"),
			`<div title="<!--"><h1>Old</h1></div><div title="<title>Fake</title>"><title>New</title></div>`,
		);

		const escaped = escapeInlineJs('window.HELPER = "<!-- </script> ok";');
		assert.ok(!escaped.includes("<!--"));
		assert.ok(!escaped.includes("</script"));
		assert.ok(escaped.includes("<\\!--"));
		assert.ok(escaped.includes("<\\/script"));

		// Verify relayScriptFor shim normalizes uppercase & strips ?query/#hash on forged PNG lookups
		const sampleHash = "0123456789abcdef";
		const relay = relayScriptFor("https://arcade.example", {
			[`${FORGE_PATH}/pf-${sampleHash}.png`]: "data:image/png;base64,AA==",
		});
		assert.ok(relay.includes(".split(/[?#]/,1)[0]"));
		assert.ok(relay.includes(".toLowerCase()"));

		// 2. End-to-end gamePage & exportGamePage route handler tests via real Pi Roam kindServer + local asset server
		const assetSrv = http.createServer((req, res) => {
			if (req.url === "/packs/libs/helper.js") {
				res.writeHead(200, { "Content-Type": "application/javascript" });
				if (req.method === "HEAD") {
					res.end();
					return;
				}
				res.end('window.HELPER = "<!-- </script> ok";');
				return;
			}
			res.writeHead(404);
			res.end();
		});
		await new Promise<void>((resolve) => assetSrv.listen(0, "127.0.0.1", resolve));
		const { port } = assetSrv.address() as AddressInfo;
		const k = await kindServer({ name: arcadePlugin.name, root: ROOT, server: arcadeServer }, StudioKind, context);
		try {
			const samplePngB64 = makeTestPng(16, 16).toString("base64");
			const hashes = Array.from({ length: 40 }, (_, i) => i.toString(16).padStart(16, "0"));
			const html40 = [
				"<!DOCTYPE html><html>",
				`<style>.hero{background:url('${FORGE_PATH}/PF-${hashes[39]!.toUpperCase()}.png?v=9')}</style>`,
				`<div><img src="${FORGE_PATH}/pf-${hashes[35]}.png?cache=1"></div>`,
				'<head><meta data-x=">" http-equiv="Content-Security-Policy" content="default-src *"><title data-t=">">Forty Sprites</title></head><body>',
				"<h1>Forty Sprites</h1>",
				`<script src="${FORGE_PATH}/pixel-forge.min.js?v=2"></script>`,
				'<script src="./assets/packs/libs/helper.js"></script>',
				`<script>const sprites = ${JSON.stringify(hashes.map((h) => `${FORGE_PATH}/pf-${h}.png`))}; requestAnimationFrame(()=>{});</script>`,
				"</body></html>",
			].join("\n");

			await k.host.root(async (ctx) => {
				const seeded = await ctx.get(OneThing, { kind: StudioKind.name });
				await until(seeded.thing, (id) => id !== "", within("seeded arcade studio", ctx));
				const studio = seeded.thing.value as StudioId;
				const store = await ctx.get(ArcadeStore, {});

				// Persist legacy `assetBaseUrl: "/"` directly into Studio store to verify export guard against empty `bareBaseRe`
				await store.updateStudioSettings(
					{
						studio,
						settings: {
							...defaultStudioSettings(),
							privacyBlocklist: ["Leo"],
							sidecars: {
								assetApiUrl: `http://127.0.0.1:${port}/api`,
								assetBaseUrl: "/",
							},
						},
					},
					ctx,
				);

				for (const hash of hashes) {
					await store.putForgedPng({ hash, pngB64: samplePngB64 }, ctx);
				}

				const ws = await ctx.get(Workspace, { workspace: k.pi });
				const made = await ws.makeThing!(
					{
						kind: RobotKind.name,
						name: "Robo",
						input: {
							robot: "Robo",
							child: "Ada",
							age: 9,
							language: "en",
							spokenRobotName: "",
							theme: "cyber",
							voice: null,
							listenPauseSec: 1.4,
							dailyNewGamesLimit: null,
							sources: [],
							model: null,
						},
					},
					ctx,
				);
				const robotId = made.thing as RobotId;
				const robotRef = await ctx.get(RobotKind.contract, { workspace: k.pi, thing: robotId });
				const saved = await withTicks(robotRef, "build")!.saveGame(
					{ title: "Forty Sprites", emoji: "🎮", html: html40 },
					ctx,
				);

				// Test live gamePage route (40 forged PNGs > 32 cap, static img/CSS inlined, relay before <div>)
				const liveRes = (await gamePage(
					{
						params: { workspace: k.pi, robot: robotId, game: saved.game },
						origin: "https://arcade.example",
						query: new URLSearchParams(),
					} as never,
					ctx,
				)) as { kind: string; status: number; body: string };
				assert.equal(liveRes.kind, "html");
				assert.equal(liveRes.status, 200);
				// All 40 hashes (including #39, beyond old 32 cap) must be present in forgeDataMap!
				assert.ok(liveRes.body.includes(`${FORGE_PATH}/pf-${hashes[39]}.png`));
				// Static <img> and CSS url() forge refs are inlined directly to data:image/png;base64,...
				assert.ok(liveRes.body.includes(`<div><img src="data:image/png;base64,${samplePngB64}"></div>`));
				assert.ok(liveRes.body.includes(`url('data:image/png;base64,${samplePngB64}')`));
				// pixel-forge.min.js?v=2 is inlined
				assert.ok(!liveRes.body.includes(`src="${FORGE_PATH}/pixel-forge.min.js?v=2"`));
				// Relay script is injected BEFORE the leading <style>/<div> (prologue-anchored)
				assert.ok(liveRes.body.indexOf("function memStore()") < liveRes.body.indexOf("<style>.hero"));

				// Test exportGamePage route (assetBaseUrl="/" guard, external .js <!-- + </script escape, ?v=2 forge JS, CSP before <div>)
				const expRes = (await exportGamePage(
					{
						params: { workspace: k.pi, robot: robotId, game: saved.game },
						origin: "https://arcade.example",
						query: new URLSearchParams({ renameTitle: "Star Quest" }),
					} as never,
					ctx,
				)) as unknown as { kind: string; size: number; read: (o: number, l: number) => Promise<Uint8Array> };
				assert.equal(expRes.kind, "bytes");
				const expHtml = Buffer.from(await expRes.read(0, expRes.size)).toString("utf8");
				assert.ok(expHtml.includes('<title data-t=">">Star Quest</title>'));
				assert.ok(expHtml.includes("<h1>Star Quest</h1>"));
				assert.ok(expHtml.includes(OFFLINE_CSP_META));
				assert.ok(
					expHtml.indexOf(OFFLINE_CSP_META) < expHtml.indexOf("<style>.hero"),
					"CSP must precede leading markup",
				);
				assert.ok(!expHtml.includes('content="default-src *"'), "Quoted > CSP meta must be stripped");
				assert.ok(
					!expHtml.includes(`src="${FORGE_PATH}/pixel-forge.min.js?v=2"`),
					"forge JS with ?query must be inlined",
				);
				assert.ok(
					expHtml.includes('window.HELPER = "<\\!-- <\\/script> ok";'),
					"Inlined external .js must escape <!-- and </script",
				);
				assert.ok(!expHtml.includes("./assets./assets"), "Legacy assetBaseUrl='/' must not corrupt HTML");
			}, context);
		} finally {
			await k.close();
			await new Promise<void>((resolve) => assetSrv.close(() => resolve()));
		}
	});

	it("redacts privacyBlocklist findings for non-root callers in exportGamePage (SEC-04) and blocks path-normalization bypass in dynamicManifestRoute (SEC-06)", async () => {
		const k = await kindServer({ name: arcadePlugin.name, root: ROOT, server: arcadeServer }, StudioKind, context);
		try {
			const studio = await k.host.root(async (ctx) => {
				const seeded = await ctx.get(OneThing, { kind: StudioKind.name });
				await until(seeded.thing, (id) => id !== "", within("seeded arcade studio", ctx));
				return seeded.thing.value as StudioId;
			}, context);

			const labWs = await k.workspace("sec04-lab" as SessionId);
			const { robotId, gameId } = await k.host.root(async (ctx) => {
				const store = await ctx.get(ArcadeStore, {});
				await store.updateStudioSettings(
					{
						studio,
						settings: { ...defaultStudioSettings(), privacyBlocklist: ["TopSecretWord"] },
					},
					ctx,
				);
				const ws = await ctx.get(Workspace, { workspace: labWs });
				const made = await ws.makeThing!(
					{
						kind: RobotKind.name,
						name: "Robo",
						input: {
							robot: "Robo",
							child: "Ada",
							age: 9,
							language: "en",
							spokenRobotName: "",
							theme: "cyber",
							voice: null,
							listenPauseSec: 1.4,
							dailyNewGamesLimit: null,
							sources: [],
							model: null,
						},
					},
					ctx,
				);
				const rId = made.thing as RobotId;
				const rRef = await ctx.get(RobotKind.contract, { workspace: labWs, thing: rId });
				const saved = await withTicks(rRef, "build")!.saveGame(
					{
						title: "Star Hop",
						emoji: "⭐",
						html: "<!doctype html><html><head><title>Star Hop</title></head><body><h1>Star Hop</h1><script>requestAnimationFrame(()=>{});</script></body></html>",
					},
					ctx,
				);
				return { robotId: rId, gameId: saved.game };
			}, context);

			const mockRuntime = { value: { host: k.host } as unknown as ServerRuntime };

			// 1. Single-lab Editor (configure on labWs/robot, NO root Studio manage) cannot probe privacyBlocklist via ?renameTitle=
			const singleLabEditor = await k.person("SingleLabEditor", labWs);
			await k.role(labWs, robotId, { kind: "person", person: singleLabEditor.person }, "editor");

			const editorRes = await k.host.root(
				(ctx) =>
					exportGamePage(
						{
							params: { workspace: labWs, robot: robotId, game: gameId },
							origin: "https://arcade.example",
							query: new URLSearchParams({ renameTitle: "TopSecretWord" }),
						} as never,
						ctx,
						mockRuntime,
					),
				context,
				{ principal: singleLabEditor },
			);
			assert.equal(editorRes.kind, "json");
			assert.equal(editorRes.status, 422);
			const editorFindings = (editorRes as unknown as { value: { findings: string[] } }).value.findings;
			assert.ok(editorFindings.length > 0);
			assert.ok(
				editorFindings.every((f) => !f.includes("TopSecretWord")),
				"Single-lab Editor must receive redacted privacy findings on export",
			);

			// 2. Child-lab Admin (admin on child labWs only, NOT root Studio manage at k.pi) also receives redacted findings
			const childLabAdmin = await k.person("ChildLabAdmin", labWs);
			await k.role(labWs, labWs, { kind: "person", person: childLabAdmin.person }, "admin");
			await k.role(labWs, robotId, { kind: "person", person: childLabAdmin.person }, "admin");

			const childAdminRes = await k.host.root(
				(ctx) =>
					exportGamePage(
						{
							params: { workspace: labWs, robot: robotId, game: gameId },
							origin: "https://arcade.example",
							query: new URLSearchParams({ renameTitle: "TopSecretWord" }),
						} as never,
						ctx,
						mockRuntime,
					),
				context,
				{ principal: childLabAdmin },
			);
			assert.equal(childAdminRes.kind, "json");
			assert.equal(childAdminRes.status, 422);
			const childAdminFindings = (childAdminRes as unknown as { value: { findings: string[] } }).value.findings;
			assert.ok(childAdminFindings.length > 0);
			assert.ok(
				childAdminFindings.every((f) => !f.includes("TopSecretWord")),
				"Child-lab Admin without root Studio manage must receive redacted privacy findings",
			);

			// 3. Root Studio Admin (manage on Studio in k.pi + configure on robot) sees unredacted diagnostic term
			const rootAdmin = await k.person("RootAdmin");
			await k.role(k.pi, studio, { kind: "person", person: rootAdmin.person }, "admin");
			await k.role(labWs, robotId, { kind: "person", person: rootAdmin.person }, "admin");

			const adminRes = await k.host.root(
				(ctx) =>
					exportGamePage(
						{
							params: { workspace: labWs, robot: robotId, game: gameId },
							origin: "https://arcade.example",
							query: new URLSearchParams({ renameTitle: "TopSecretWord" }),
						} as never,
						ctx,
						mockRuntime,
					),
				context,
				{ principal: rootAdmin },
			);
			assert.equal(adminRes.kind, "json");
			assert.equal(adminRes.status, 422);
			const adminFindings = (adminRes as unknown as { value: { findings: string[] } }).value.findings;
			assert.ok(
				adminFindings.some((f) => f.includes("TopSecretWord")),
				"Root Studio Admin should receive unredacted finding for diagnostics",
			);

			// 4. SEC-06: dynamicManifestRoute blocks dot-segment protocol-relative bypass (`/a/..//evil.com/`)
			const manifestBypass = await k.host.root(
				(ctx) =>
					dynamicManifestRoute(
						{
							params: { workspace: labWs, robot: robotId },
							origin: "https://arcade.example",
							query: new URLSearchParams({ start: "/a/..//evil.com/?app=arcade.gamelab.app" }),
						} as never,
						ctx,
					),
				context,
				{ principal: singleLabEditor },
			);
			assert.equal(manifestBypass.kind, "json");
			assert.equal(manifestBypass.status, 200);
			assert.equal(
				(manifestBypass as unknown as { value: { start_url: string } }).value.start_url,
				"/?app=arcade.gamelab.app",
				"Normalized //evil.com/ pathname must fall back to default start_url",
			);

			const manifestValid = await k.host.root(
				(ctx) =>
					dynamicManifestRoute(
						{
							params: { workspace: labWs, robot: robotId },
							origin: "https://arcade.example",
							query: new URLSearchParams({ start: "/lab/play?app=arcade.gamelab.app&token=secret123" }),
						} as never,
						ctx,
					),
				context,
				{ principal: singleLabEditor },
			);
			assert.equal(manifestValid.kind, "json");
			assert.equal(manifestValid.status, 200);
			assert.equal(
				(manifestValid as unknown as { value: { start_url: string } }).value.start_url,
				"/lab/play?app=arcade.gamelab.app",
			);
		} finally {
			await k.close();
		}
	});
});

describe("scripts/check-privacy-hygiene.mjs hardening", () => {
	const scriptPath = path.resolve(import.meta.dirname, "..", "scripts", "check-privacy-hygiene.mjs");

	it("catches *.ts.net, Tailscale IPv6, sk-ant keys, compound names, legacy tables, and fails closed on unreadable store DB", () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "arcade-sec-hygiene-"));
		try {
			const dbPath = path.join(tmpDir, "legacy.sqlite");
			const db = new DatabaseSync(dbPath);
			db.exec(`CREATE TABLE "demo.gamelab.store:demo.gamelab.robots" (robot TEXT PRIMARY KEY, settings TEXT);`);
			const legacyKid = "QuasarLegacyKid";
			db.prepare(`INSERT INTO "demo.gamelab.store:demo.gamelab.robots" VALUES (?, ?)`).run(
				"r1" as RobotId,
				JSON.stringify({ child: legacyKid, robot: "Beeper", spokenRobotName: "" }),
			);
			db.close();

			const scanDir = path.join(tmpDir, "repo");
			fs.mkdirSync(scanDir);
			fs.writeFileSync(path.join(scanDir, "clean.ts"), "export const strong = 'CHANGELOG';\n");

			// Clean repo passes with legacy table loaded
			const okOut = execFileSync(process.execPath, [scriptPath], {
				env: {
					...process.env,
					ARCADE_PRIVACY_SCAN_ROOT: scanDir,
					ARCADE_PRIVACY_STORE_DB: dbPath,
					ARCADE_PRIVACY_EXTRA: "",
				},
				encoding: "utf8",
			});
			assert.ok(okOut.includes("PRIVACY HYGIENE CHECK PASSED"));

			// Compound name from legacy table + custom *.ts.net + Tailscale IPv6 + Anthropic key are all caught!
			const customTs = ["srv", "myorg", "ts", "net"].join(".");
			const ts6 = ["fd7a", "115c", "a1e0", "42::1"].join(":");
			const antKey = ["sk", "ant", "api03", "abcdefghijklmnopqrstuvwx"].join("-");
			fs.writeFileSync(path.join(scanDir, "leaks.txt"), `${legacyKid}Game\n${customTs}\n${ts6}\n${antKey}\n`);
			let stderr = "";
			try {
				execFileSync(process.execPath, [scriptPath], {
					env: {
						...process.env,
						ARCADE_PRIVACY_SCAN_ROOT: scanDir,
						ARCADE_PRIVACY_STORE_DB: dbPath,
						ARCADE_PRIVACY_EXTRA: "",
					},
					encoding: "utf8",
					stdio: "pipe",
				});
				assert.fail("Expected scanner to fail on leaks");
			} catch (err) {
				stderr = String((err as { stderr?: string }).stderr ?? "");
			}
			assert.ok(stderr.includes("learned-privacy-term-#"));
			assert.ok(stderr.includes("tailscale-fqdn"));
			assert.ok(stderr.includes("tailscale-ipv6"));
			assert.ok(stderr.includes("anthropic-key"));
			assert.ok(!stderr.includes(legacyKid), "Never echo learned personal names");

			// Fail closed when ARCADE_PRIVACY_STORE_DB points to a missing file
			assert.throws(
				() =>
					execFileSync(process.execPath, [scriptPath], {
						env: {
							...process.env,
							ARCADE_PRIVACY_SCAN_ROOT: scanDir,
							ARCADE_PRIVACY_STORE_DB: path.join(tmpDir, "does-not-exist.sqlite"),
						},
						stdio: "pipe",
					}),
				"Missing explicit ARCADE_PRIVACY_STORE_DB must fail closed",
			);

			// Fail closed when ARCADE_PRIVACY_STORE_DB points to a corrupt non-SQLite file
			const badDb = path.join(tmpDir, "corrupt.sqlite");
			fs.writeFileSync(badDb, "definitely not a sqlite database");
			assert.throws(
				() =>
					execFileSync(process.execPath, [scriptPath], {
						env: { ...process.env, ARCADE_PRIVACY_SCAN_ROOT: scanDir, ARCADE_PRIVACY_STORE_DB: badDb },
						stdio: "pipe",
					}),
				"Corrupt explicit ARCADE_PRIVACY_STORE_DB must fail closed",
			);

			// SEC-11: NFKC normalization catches NFD-encoded filenames AND NFD-encoded file contents
			const nfdDir = path.join(tmpDir, "repo-nfd");
			fs.mkdirSync(nfdDir);
			const nfkcFilenameTerm = "ÜbungLeak";
			const nfkcLineTerm = "MünchenLeak";
			const nfdPath = path.join(nfdDir, `${nfkcFilenameTerm.normalize("NFD")}.txt`);
			fs.writeFileSync(nfdPath, "clean content\n");
			let nfdPathErr = "";
			try {
				execFileSync(process.execPath, [scriptPath], {
					env: {
						...process.env,
						ARCADE_PRIVACY_SCAN_ROOT: nfdDir,
						ARCADE_PRIVACY_STORE_DB: dbPath,
						ARCADE_PRIVACY_EXTRA: `${nfkcFilenameTerm},${nfkcLineTerm}`,
					},
					encoding: "utf8",
					stdio: "pipe",
				});
				assert.fail("Expected scanner to catch NFD-encoded filename");
			} catch (err) {
				nfdPathErr = String((err as { stderr?: string }).stderr ?? "");
			}
			assert.ok(nfdPathErr.includes("forbidden path segment"));
			assert.ok(!nfdPathErr.includes(nfkcFilenameTerm));

			fs.rmSync(nfdPath);
			fs.writeFileSync(path.join(nfdDir, "notes.txt"), `Visit ${nfkcLineTerm.normalize("NFD")} soon\n`);
			let nfdLineErr = "";
			try {
				execFileSync(process.execPath, [scriptPath], {
					env: {
						...process.env,
						ARCADE_PRIVACY_SCAN_ROOT: nfdDir,
						ARCADE_PRIVACY_STORE_DB: dbPath,
						ARCADE_PRIVACY_EXTRA: `${nfkcFilenameTerm},${nfkcLineTerm}`,
					},
					encoding: "utf8",
					stdio: "pipe",
				});
				assert.fail("Expected scanner to catch NFD-encoded file line");
			} catch (err) {
				nfdLineErr = String((err as { stderr?: string }).stderr ?? "");
			}
			assert.ok(nfdLineErr.includes("learned-privacy-term-#"));
			assert.ok(!nfdLineErr.includes(nfkcLineTerm));

			// L4: Invisible Unicode format chars (\u200b ZWSP, \u00ad soft hyphen, \u034f CGJ, \u202e BiDi) stripped before+after NFKC
			fs.writeFileSync(path.join(nfdDir, "notes.txt"), `Visit M\u200bü\u00adn\u034fchen\u202eLeak soon\n`);
			let cfLineErr = "";
			try {
				execFileSync(process.execPath, [scriptPath], {
					env: {
						...process.env,
						ARCADE_PRIVACY_SCAN_ROOT: nfdDir,
						ARCADE_PRIVACY_STORE_DB: dbPath,
						ARCADE_PRIVACY_EXTRA: `${nfkcFilenameTerm},${nfkcLineTerm}`,
					},
					encoding: "utf8",
					stdio: "pipe",
				});
				assert.fail("Expected scanner to catch invisible Unicode format char obfuscation");
			} catch (err) {
				cfLineErr = String((err as { stderr?: string }).stderr ?? "");
			}
			assert.ok(cfLineErr.includes("learned-privacy-term-#"));
			assert.ok(!cfLineErr.includes(nfkcLineTerm));

			// L2: Decomposed diacritic split by ZWSP (`Mu\u200b\u0308nchenLeak`) normalizes cleanly to NFC `MünchenLeak`!
			fs.writeFileSync(path.join(nfdDir, "notes.txt"), `Visit Mu\u200b\u0308nchenLeak soon\n`);
			let splitDiacriticErr = "";
			try {
				execFileSync(process.execPath, [scriptPath], {
					env: {
						...process.env,
						ARCADE_PRIVACY_SCAN_ROOT: nfdDir,
						ARCADE_PRIVACY_STORE_DB: dbPath,
						ARCADE_PRIVACY_EXTRA: `${nfkcFilenameTerm},${nfkcLineTerm}`,
					},
					encoding: "utf8",
					stdio: "pipe",
				});
				assert.fail("Expected scanner to catch ZWSP-split NFD diacritic");
			} catch (err) {
				splitDiacriticErr = String((err as { stderr?: string }).stderr ?? "");
			}
			assert.ok(splitDiacriticErr.includes("learned-privacy-term-#"));
			assert.ok(!splitDiacriticErr.includes(nfkcLineTerm));
		} finally {
			fs.rmSync(tmpDir, { recursive: true, force: true });
		}
	});

	it("handles H1 U+0130 index alignment and H3 SVG foreign content in replaceExternalScriptTags & replaceElementInner", () => {
		const dottedI = "\u0130";
		const htmlWithDottedI = `<!doctype html><html><head><title>Old ${dottedI} Title</title></head><body><p>${dottedI.repeat(5)}</p><script src="${FORGE_PATH}/pixel-forge.min.js"></script></body></html>`;
		const extRes = replaceExternalScriptTags(
			htmlWithDottedI,
			(src) => src.includes("pixel-forge.min.js"),
			() => "<script>/*inlined*/</script>",
		);
		assert.equal(extRes.replaced, 1);
		assert.ok(extRes.html.includes("<script>/*inlined*/</script>"));
		assert.ok(!extRes.html.includes("pixel-forge.min.js"));

		const renamed = replaceElementInner(`${dottedI.repeat(4)}<title>Before</title>`, "title", false, () => "After");
		assert.equal(renamed, `${dottedI.repeat(4)}<title>After</title>`);

		// H3: SVG CDATA does not hide external script tag, and SVG `<title>` is not clobbered when rewriting HTML `<title>`
		const svgCdataExt = `<svg><![CDATA[ ><a title=" ]]><script src="${FORGE_PATH}/pixel-forge.min.js"></script> "></svg>`;
		const svgExtRes = replaceExternalScriptTags(
			svgCdataExt,
			(src) => src.includes("pixel-forge.min.js"),
			() => "<script>/*inlined*/</script>",
		);
		assert.equal(svgExtRes.replaced, 1);
		assert.ok(svgExtRes.html.includes("<script>/*inlined*/</script>"));

		const svgAndDocTitle = `<svg><title>Icon</title></svg><title>Doc</title>`;
		const docOnlyRenamed = replaceElementInner(svgAndDocTitle, "title", false, () => "NewDoc");
		assert.equal(docOnlyRenamed, `<svg><title>Icon</title></svg><title>NewDoc</title>`);
	});
});
