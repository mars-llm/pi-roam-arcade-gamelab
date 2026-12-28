// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Marsmensch <928334+Marsmensch@users.noreply.github.com>
// Server & Worker Node.js pre-flight validator: combines V8 native syntax parsing (`node:vm` Script),
// O(N) block-scoped TDZ detection, sprite-sheet slicing checks, and shared sandbox/60-FPS guardrails.
// Runs on EVERY `saveGame`, `editGame` (atomically on full post-edit HTML), and `proposeUpgrade` before persisting.

import vm from "node:vm";
import { matchesSandboxTrap, PERF_TRAPS, SANDBOX_TRAPS } from "./audit.ts";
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
	for (const { code, startLine, isModule } of extractInlineScripts(html)) {
		if (isModule) {
			defects.push({
				kind: "structure",
				line: startLine,
				message: `Inline <script type="module"> near line ${startLine} is unsupported in offline file:// exports — use a classic <script> tag.`,
			});
			continue;
		}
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
	return defects;
}

const REAL_VISUAL_ASSET_RE =
	/(?:\/assets\/packs\/|\/x\/arcade\.gamelab\/forge\/|data:image\/(?:png|webp|jpeg|svg\+xml)|new\s+Image\s*\(|GameKit\.loadImages|gamelab-kit\.min\.js|createElement\s*\(\s*["']img["']\s*\))/i;

/**
 * Checks that full newly built games (`> 4 KB`) use real visual assets (catalog sprites/backgrounds,
 * built-in Pixel Forge strips, or Image/SVG sprites) rather than pure primitive `ctx.arc()`/`fillRect()` shapes.
 */
export function hasRealVisualAssets(html: string): boolean {
	if (REAL_VISUAL_ASSET_RE.test(html)) return true;
	// Allow intentional rich inline SVG game art (multi-path vector sprites)
	const svgCount = (html.match(/<svg\b/gi) ?? []).length;
	return svgCount >= 2;
}

/** Full server/worker pre-flight check for a complete HTML5 game page. Returns `null` if clean, or rejection reason. */
export function validateGameHtmlOnServer(
	html: string,
	maxHtmlKb = 220,
	options: {
		readonly strictSandboxGuard?: boolean;
		readonly enforcePerformanceBudget?: boolean;
		readonly requireVisualAssets?: boolean;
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

	// 4. 60-FPS performance guardrails
	if (enforcePerformanceBudget && byteLen > 1500) {
		for (const trap of PERF_TRAPS) {
			if (trap.re.test(html)) problems.push(trap.msg);
		}
	}

	// 5. Visual-craft gate on full new games: reject lazy zero-sprite primitive-only builds!
	if (options.requireVisualAssets === true && byteLen > 4000 && !hasRealVisualAssets(html)) {
		problems.push(
			"VISUAL CRAFT GATE: New games must load real sprites/backgrounds from arcade__gamelab__robot__assets (or forge animated sprites with arcade__gamelab__studio__forge-sprite) instead of primitive ctx.arc()/fillRect() shapes.",
		);
	}

	return problems.length > 0 ? `GAME GUARDRAIL REJECTED — ${problems.slice(0, 5).join(" | ")}` : null;
}
