// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Marsmensch <928334+Marsmensch@users.noreply.github.com>
// Server & Worker Node.js pre-flight validator: combines V8 native syntax parsing (`node:vm` Script),
// O(N) block-scoped TDZ detection, sprite-sheet slicing checks, and shared sandbox/60-FPS guardrails.
// Runs on EVERY `saveGame`, `editGame` (atomically on full post-edit HTML), and `proposeUpgrade` before persisting.

import vm from "node:vm";
import {
	detectGameplayFairnessFindings,
	extractJsForAudit,
	matchesSandboxTrap,
	PERF_TRAPS,
	SANDBOX_TRAPS,
} from "./audit.ts";
import {
	detectHtmlScriptDefects,
	extractInlineScripts,
	findUnclosedScriptLine,
	type ScriptDefect,
} from "./script-validator.ts";

/** Validates inline `<script>` syntax using V8's native parser (parse-only, never executes untrusted code). */
export function checkScriptsSyntaxV8(html: string): readonly ScriptDefect[] {
	const defects: ScriptDefect[] = [];
	const unclosedLine = findUnclosedScriptLine(html);
	if (unclosedLine !== null) {
		defects.push({
			kind: "structure",
			line: unclosedLine,
			message: `Unclosed <script> tag starting near line ${unclosedLine}: HTML appears truncated before </script>.`,
		});
		return defects;
	}
	const classicBlocks: { readonly code: string; readonly startLine: number }[] = [];
	for (const { code, startLine, isModule } of extractInlineScripts(html)) {
		if (isModule) {
			defects.push({
				kind: "structure",
				line: startLine,
				message: `Inline <script type="module"> near line ${startLine} is unsupported in offline file:// exports — use a classic <script> tag.`,
			});
			continue;
		}
		classicBlocks.push({ code, startLine });
		try {
			new vm.Script(code, { filename: "game.html", lineOffset: startLine - 1 });
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			const stackLine = err instanceof Error ? /:(\d+)/.exec(err.stack ?? "")?.[1] : undefined;
			const line = stackLine ? Number(stackLine) : startLine;
			defects.push({
				kind: "syntax",
				line,
				message: `JavaScript SyntaxError near line ${line}: ${msg}`,
			});
		}
	}
	// Combined classic-scripts parse catches cross-script global lexical redeclarations (`const`/`let`/`class`).
	if (defects.length === 0 && classicBlocks.length > 1) {
		// Leading `;\n` prevents a `"use strict"` prologue in block 1 from changing strict-mode parsing of block 2.
		const combined = `;\n${classicBlocks.map((b) => b.code).join("\n;\n")}`;
		try {
			new vm.Script(combined, { filename: "game.html" });
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			defects.push({
				kind: "syntax",
				line: classicBlocks[1]!.startLine,
				message: `Cross-script JavaScript SyntaxError near line ${classicBlocks[1]!.startLine}: ${msg}`,
			});
		}
	}
	return defects;
}

const REAL_RASTER_ASSET_RE =
	/(?:\/assets\/packs\/|\/x\/arcade\.gamelab\/forge\/|data:image\/(?:png|webp|jpeg)|GameKit\.loadImages)/i;
const REAL_IMAGE_SPRITE_RE = /(?:new\s+Image\s*\(|createElement\s*\(\s*["']img["']\s*\))/i;
const REAL_SVG_ASSET_RE = /(?:data:image\/svg\+xml|<svg\b)/i;

/**
 * Checks that full newly built games (`> 4 KB`) use real visual assets rather than primitive
 * `ctx.arc()`/`fillRect()` shapes or lazy SVG-only fallbacks when a real asset catalog is active.
 */
export function hasRealVisualAssets(html: string, requireRasterAssets = false): boolean {
	if (REAL_RASTER_ASSET_RE.test(html)) return true;
	if (requireRasterAssets) return false;
	return REAL_IMAGE_SPRITE_RE.test(html) || REAL_SVG_ASSET_RE.test(html);
}

/** Full server/worker pre-flight check for a complete HTML5 game page. Returns `null` if clean, or rejection reason. */
export function validateGameHtmlOnServer(
	html: string,
	maxHtmlKb = 220,
	options: {
		readonly strictSandboxGuard?: boolean;
		readonly enforcePerformanceBudget?: boolean;
		readonly requireVisualAssets?: boolean;
		readonly requireRasterAssets?: boolean;
		readonly enforceGameplayFairness?: boolean;
	} = {},
): string | null {
	const problems: string[] = [];
	const strictSandboxGuard = options.strictSandboxGuard !== false;
	const enforcePerformanceBudget = options.enforcePerformanceBudget !== false;

	// 0. Fast size pre-check before any parser/regex work (protects against oversized DoS inputs)
	const byteLen = Buffer.byteLength(html, "utf8");
	if (byteLen > maxHtmlKb * 1024) {
		return `GAME GUARDRAIL REJECTED — HTML is ${Math.round(byteLen / 1024)} KB (limit: ${maxHtmlKb} KB). Keep assets compact.`;
	}

	// 1. Real V8 SyntaxError check on every inline <script> (and unclosed <script> detection)
	const syntaxErrs = checkScriptsSyntaxV8(html);
	for (const d of syntaxErrs) {
		problems.push(d.message);
	}

	// 2. Structural TDZ & sprite-sheet slicing checks (only when JS syntax is valid!)
	if (syntaxErrs.length === 0) {
		for (const d of detectHtmlScriptDefects(html)) {
			problems.push(d.message);
		}
	}

	// 3. Sandbox & navigation security traps
	if (strictSandboxGuard) {
		for (const trap of SANDBOX_TRAPS) {
			if (matchesSandboxTrap(trap, html)) problems.push(trap.msg);
		}
	}

	// 4. 60-FPS performance guardrails (run on comment-stripped JS so comments/HTML text never false-positive)
	if (enforcePerformanceBudget && byteLen > 1500) {
		const jsCommentsStripped = extractJsForAudit(html, false);
		for (const trap of PERF_TRAPS) {
			if (trap.re.test(jsCommentsStripped)) problems.push(trap.msg);
		}
	}

	// 5. Visual-craft gate on full new games: reject lazy zero-sprite primitive-only or SVG-only builds!
	if (
		options.requireVisualAssets === true &&
		byteLen > 4000 &&
		!hasRealVisualAssets(html, options.requireRasterAssets === true)
	) {
		problems.push(
			options.requireRasterAssets === true
				? "VISUAL CRAFT GATE: External asset catalog is active — new games must load real raster sprites & backgrounds from /assets/packs/... (via arcade__gamelab__robot__assets) and/or forged pixel-art strips from /x/arcade.gamelab/forge/... (via arcade__gamelab__studio__forge-sprite). Pure SVG-only or primitive ctx.arc()/fillRect() builds are rejected."
				: "VISUAL CRAFT GATE: New games must load real sprites/backgrounds (via arcade__gamelab__robot__assets or arcade__gamelab__studio__forge-sprite) instead of primitive ctx.arc()/fillRect() shapes.",
		);
	}

	// 6. Anti-softlock & kid-fairness gate on full newly generated games (prevents ammo softlocks, clipped floors, stunlocks at creation time).
	if (options.enforceGameplayFairness === true && byteLen > 1500) {
		for (const finding of detectGameplayFairnessFindings(html)) {
			problems.push(`FAIRNESS GATE: ${finding}`);
		}
	}

	return problems.length > 0 ? `GAME GUARDRAIL REJECTED — ${problems.slice(0, 5).join(" | ")}` : null;
}
