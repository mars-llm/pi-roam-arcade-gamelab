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

/** Full server/worker pre-flight check for a complete HTML5 game page. Returns `null` if clean, or rejection reason. */
export function validateGameHtmlOnServer(
	html: string,
	maxHtmlKb = 220,
	options: { readonly strictSandboxGuard?: boolean; readonly enforcePerformanceBudget?: boolean } = {},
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

	return problems.length > 0 ? `GAME GUARDRAIL REJECTED — ${problems.slice(0, 5).join(" | ")}` : null;
}
