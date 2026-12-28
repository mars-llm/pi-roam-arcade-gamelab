// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Marsmensch <928334+Marsmensch@users.noreply.github.com>
// Structural pre-flight HTML5 game script validator (O(N) guaranteed — zero O(N^2) bracket scans!):
// 1. Extracts all inline <script> blocks (handling `type="text/javascript; charset=utf-8"` and `</script >`)
// 2. Detects Temporal Dead Zone (TDZ) bugs in O(N) time with full lexical scoping:
//    - Precomputed O(1) bracket matching table (`matchClose` / `matchOpen`)
//    - Same-scope & synchronous higher-order array callbacks (.forEach/.map/.filter/etc.)
//    - Proper parameter binding for parenthesized arrows `(a, b) =>`, single-param arrows `a =>`,
//      class/object methods `play() { ... }`, `for (let/const ...)`, `catch (err)`, and `switch`/`case` blocks
//    - Multi-char punctuators (`&&`, `||`, `??`, `++`, `--`) so `i++ / 2` never mis-tokenizes as regex
//    - ASI newline boundary checks for deferred expression-body arrows
// 3. Detects known broken sprite-sheet slicing anti-patterns (e.g. Ninja Adventure 64x112 16x16 sliced as 16x28).

export type ScriptDefect = {
	readonly kind: "syntax" | "tdz" | "sprite-slicing" | "structure";
	readonly line: number;
	readonly message: string;
};

type TokenKind = "id" | "punct" | "str" | "num";
type Token = { readonly kind: TokenKind; readonly text: string; readonly line: number };

const SYNC_HOF_NAMES = new Set([
	"forEach",
	"map",
	"filter",
	"some",
	"every",
	"find",
	"findIndex",
	"flatMap",
	"reduce",
	"reduceRight",
	"sort",
]);

const CONTROL_PAREN_KW = new Set(["if", "for", "while", "switch", "catch", "with", "return"]);

const JS_KEYWORDS = new Set([
	"async",
	"await",
	"break",
	"case",
	"catch",
	"class",
	"const",
	"continue",
	"debugger",
	"default",
	"delete",
	"do",
	"else",
	"export",
	"extends",
	"false",
	"finally",
	"for",
	"function",
	"if",
	"import",
	"in",
	"instanceof",
	"let",
	"new",
	"null",
	"of",
	"return",
	"super",
	"switch",
	"this",
	"throw",
	"true",
	"try",
	"typeof",
	"undefined",
	"var",
	"void",
	"while",
	"with",
	"yield",
]);

const REGEX_PREV_PUNCT = new Set([
	"(",
	"[",
	"{",
	",",
	";",
	":",
	"=",
	"!",
	"?",
	"&",
	"|",
	"&&",
	"||",
	"??",
	"^",
	"~",
	"+",
	"-",
	"*",
	"/",
	"%",
	"<",
	">",
	"=>",
]);

const REGEX_PREV_KW = new Set(["return", "throw", "case", "in", "of", "typeof", "void", "delete", "new", "else"]);
const OBJ_OPEN_PREV_PUNCT = new Set(["=", "(", "[", ",", "?", "&&", "||", "??", "+"]);

type InlineScriptBlock = {
	readonly code: string;
	readonly startLine: number;
	readonly isModule: boolean;
};

/**
 * Single-pass O(N) HTML `<script>` scanner: skips HTML comments ONLY outside `<script>`/`<style>` bodies
 * (preventing both quadratic `<script ` ReDoS and false positives on `"<!--"` inside JS strings).
 */
function scanHtmlScripts(html: string): {
	readonly blocks: readonly InlineScriptBlock[];
	readonly unclosedLine: number | null;
} {
	const blocks: InlineScriptBlock[] = [];
	const lower = html.toLowerCase();
	const n = html.length;
	let pos = 0;
	let line = 1;

	const advanceTo = (target: number) => {
		for (let i = pos; i < target; i++) {
			if (html.charCodeAt(i) === 10) line++;
		}
		pos = target;
	};

	while (pos < n) {
		const lt = lower.indexOf("<", pos);
		if (lt < 0) break;
		advanceTo(lt);

		// Skip HTML comments outside script/style bodies
		if (lower.startsWith("<!--", pos)) {
			const endStd = lower.indexOf("-->", pos + 4);
			const endBang = lower.indexOf("--!>", pos + 4);
			let end = -1;
			let len = 0;
			if (endStd >= 0 && (endBang < 0 || endStd <= endBang)) {
				end = endStd;
				len = 3;
			} else if (endBang >= 0) {
				end = endBang;
				len = 4;
			}
			if (end < 0) break;
			advanceTo(end + len);
			continue;
		}

		// Skip `<style>...</style>` raw text cleanly
		if (lower.startsWith("<style", pos)) {
			const after = lower.charCodeAt(pos + 6);
			if (Number.isNaN(after) || after <= 32 || after === 62 || after === 47) {
				const openEnd = html.indexOf(">", pos + 6);
				if (openEnd < 0) break;
				const closeIdx = lower.indexOf("</style", openEnd + 1);
				if (closeIdx < 0) break;
				const closeEnd = html.indexOf(">", closeIdx + 7);
				if (closeEnd < 0) break;
				advanceTo(closeEnd + 1);
				continue;
			}
		}

		if (lower.startsWith("<script", pos)) {
			const after = lower.charCodeAt(pos + 7);
			if (after <= 32 || after === 62 || after === 47) {
				const startLine = line;
				const openEnd = html.indexOf(">", pos + 7);
				if (openEnd < 0) return { blocks, unclosedLine: startLine };
				const attrs = html.slice(pos + 7, openEnd);
				// Find matching `</script` followed by whitespace or `>`
				let searchFrom = openEnd + 1;
				let closeStart = -1;
				let closeEnd = -1;
				while (searchFrom < n) {
					const cand = lower.indexOf("</script", searchFrom);
					if (cand < 0) break;
					let p = cand + 8;
					while (p < n && lower.charCodeAt(p) <= 32) p++;
					if (p < n && lower.charCodeAt(p) === 62) {
						closeStart = cand;
						closeEnd = p + 1;
						break;
					}
					searchFrom = cand + 8;
				}
				if (closeStart < 0) return { blocks, unclosedLine: startLine };

				const code = html.slice(openEnd + 1, closeStart);
				if (!/\bsrc\s*=/i.test(attrs)) {
					const typeMatch = /\btype\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(attrs);
					const rawType =
						(typeMatch?.[1] ?? typeMatch?.[2] ?? typeMatch?.[3] ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
					let isModule = false;
					let keep = true;
					if (rawType !== "") {
						if (rawType === "module") isModule = true;
						else if (rawType !== "text/javascript" && rawType !== "application/javascript") keep = false;
					}
					if (keep && code.trim()) {
						// Compute exact start line of `code`
						let codeLine = startLine;
						for (let i = pos; i <= openEnd; i++) {
							if (html.charCodeAt(i) === 10) codeLine++;
						}
						blocks.push({ code, startLine: codeLine, isModule });
					}
				}
				advanceTo(closeEnd);
				continue;
			}
		}

		advanceTo(pos + 1);
	}
	return { blocks, unclosedLine: null };
}

/** Detects truncated/unclosed `<script>` tags in HTML (O(N) linear pass). */
export function findUnclosedScriptLine(html: string): number | null {
	return scanHtmlScripts(html).unclosedLine;
}

/** Extracts inline JavaScript blocks (O(N) linear pass; handles `; charset=...` MIME params and `</script >`). */
export function extractInlineScripts(html: string): readonly InlineScriptBlock[] {
	return scanHtmlScripts(html).blocks;
}

/** Lightweight JS tokenizer (comments, strings, template literals with `${}` interpolation, regex literals, multi-char ops). */
function tokenizeJs(code: string, baseLine: number): Token[] {
	const tokens: Token[] = [];
	let i = 0;
	let line = baseLine;
	const n = code.length;
	const templateBraceStack: number[] = [];
	const controlParenStack: boolean[] = [];
	let lastClosedControlParen = false;
	let braceDepth = 0;

	const pushTok = (kind: TokenKind, text: string, tokLine: number) => {
		if (kind === "punct" && text === "(") {
			const prev = tokens.at(-1);
			const isCtrl =
				prev?.kind === "id" &&
				(prev.text === "if" || prev.text === "for" || prev.text === "while" || prev.text === "with");
			controlParenStack.push(isCtrl);
			lastClosedControlParen = false;
		} else if (kind === "punct" && text === ")") {
			lastClosedControlParen = controlParenStack.pop() ?? false;
		} else {
			lastClosedControlParen = false;
		}
		tokens.push({ kind, text, line: tokLine });
	};

	const prevAllowsRegex = (): boolean => {
		const prev = tokens.at(-1);
		if (!prev) return true;
		if (prev.kind === "punct") {
			return REGEX_PREV_PUNCT.has(prev.text) || prev.text === "}" || (prev.text === ")" && lastClosedControlParen);
		}
		if (prev.kind === "id") return REGEX_PREV_KW.has(prev.text);
		return false;
	};

	const readTemplateChunk = () => {
		while (i < n) {
			const ch = code[i]!;
			if (ch === "\\") {
				if (code[i + 1] === "\n") line++;
				i += 2;
				continue;
			}
			if (ch === "`") {
				i++;
				pushTok("str", "`...`", line);
				return;
			}
			if (ch === "$" && code[i + 1] === "{") {
				i += 2;
				pushTok("str", "`...`", line);
				pushTok("punct", "(", line);
				templateBraceStack.push(braceDepth);
				braceDepth++;
				return;
			}
			if (ch === "\n") line++;
			i++;
		}
	};

	while (i < n) {
		const ch = code[i]!;
		if (ch === "\n") {
			line++;
			i++;
			continue;
		}
		if (ch === " " || ch === "\t" || ch === "\r") {
			i++;
			continue;
		}
		if (ch === "/" && code[i + 1] === "/") {
			i += 2;
			while (i < n && code[i] !== "\n") i++;
			continue;
		}
		if (ch === "/" && code[i + 1] === "*") {
			i += 2;
			while (i < n && !(code[i] === "*" && code[i + 1] === "/")) {
				if (code[i] === "\n") line++;
				i++;
			}
			i += 2;
			continue;
		}
		if (ch === "'" || ch === '"') {
			const quote = ch;
			const startLine = line;
			i++;
			while (i < n && code[i] !== quote) {
				if (code[i] === "\\") {
					if (code[i + 1] === "\n") line++;
					i += 2;
					continue;
				}
				if (code[i] === "\n") line++;
				i++;
			}
			i++;
			pushTok("str", `${quote}...${quote}`, startLine);
			continue;
		}
		if (ch === "`") {
			i++;
			readTemplateChunk();
			continue;
		}
		if (ch === "/" && prevAllowsRegex()) {
			const startLine = line;
			i++;
			let inClass = false;
			while (i < n) {
				const c = code[i]!;
				if (c === "\\") {
					i += 2;
					continue;
				}
				if (c === "[") inClass = true;
				else if (c === "]") inClass = false;
				else if (c === "/" && !inClass) {
					i++;
					while (i < n && /[a-z]/i.test(code[i]!)) i++;
					break;
				} else if (c === "\n") {
					line++;
					break;
				}
				i++;
			}
			pushTok("str", "/.../", startLine);
			continue;
		}
		if (/[A-Za-z_$]/.test(ch)) {
			const start = i;
			i++;
			while (i < n && /[A-Za-z0-9_$]/.test(code[i]!)) i++;
			pushTok("id", code.slice(start, i), line);
			continue;
		}
		if (/[0-9]/.test(ch)) {
			const start = i;
			i++;
			while (i < n && /[0-9a-fA-FxXoObBn._eE]/.test(code[i]!)) i++;
			pushTok("num", code.slice(start, i), line);
			continue;
		}
		// Multi-char punctuators (including ++, --, &&, ||, ??, =>, ?., ...)
		const two = code.slice(i, i + 2);
		if (
			two === "=>" ||
			two === "?." ||
			two === "&&" ||
			two === "||" ||
			two === "??" ||
			two === "++" ||
			two === "--"
		) {
			pushTok("punct", two, line);
			i += 2;
			continue;
		}
		if (ch === "." && code[i + 1] === "." && code[i + 2] === ".") {
			pushTok("punct", "...", line);
			i += 3;
			continue;
		}
		if (ch === "}" && templateBraceStack.length > 0 && braceDepth - 1 === templateBraceStack.at(-1)) {
			templateBraceStack.pop();
			braceDepth--;
			i++;
			pushTok("punct", ")", line);
			readTemplateChunk();
			continue;
		}
		if (ch === "{") braceDepth++;
		else if (ch === "}") braceDepth = Math.max(0, braceDepth - 1);
		pushTok("punct", ch, line);
		i++;
	}
	return tokens;
}

/** O(N) precomputed bracket match table so every matching-delimiter lookup is O(1). */
function buildMatchCloseTable(tokens: readonly Token[]): Int32Array {
	const len = tokens.length;
	const matchClose = new Int32Array(len).fill(-1);
	const parenStack: number[] = [];
	const bracketStack: number[] = [];
	const braceStack: number[] = [];

	for (let k = 0; k < len; k++) {
		const t = tokens[k]!;
		if (t.kind !== "punct") continue;
		if (t.text === "(") parenStack.push(k);
		else if (t.text === ")") {
			const open = parenStack.pop();
			if (open !== undefined) matchClose[open] = k;
		} else if (t.text === "[") bracketStack.push(k);
		else if (t.text === "]") {
			const open = bracketStack.pop();
			if (open !== undefined) matchClose[open] = k;
		} else if (t.text === "{") braceStack.push(k);
		else if (t.text === "}") {
			const open = braceStack.pop();
			if (open !== undefined) matchClose[open] = k;
		}
	}
	return matchClose;
}

/** Advances past an optional `= expr` default initializer up to the next top-level `,` or `endIdx`. */
function skipDefaultInitializer(tokens: readonly Token[], startIdx: number, endIdx: number): number {
	if (tokens[startIdx]?.kind !== "punct" || tokens[startIdx]?.text !== "=") return startIdx;
	let k = startIdx + 1;
	let depth = 0;
	while (k < endIdx) {
		const p = tokens[k]!;
		if (p.kind === "punct") {
			if (p.text === "(" || p.text === "[" || p.text === "{") depth++;
			else if (p.text === ")" || p.text === "]" || p.text === "}") depth--;
			else if (p.text === "," && depth === 0) break;
		}
		k++;
	}
	return k;
}

type Scope = {
	readonly parent: Scope | null;
	readonly deferred: boolean;
	readonly decls: Map<
		string,
		{
			readonly declTokenIdx: number;
			readonly declLine: number;
			readonly initStartIdx: number;
			readonly initEndIdx: number;
		}
	>;
	readonly refs: { readonly name: string; readonly tokenIdx: number; readonly line: number }[];
};

function makeScope(parent: Scope | null, deferred: boolean): Scope {
	return { parent, deferred, decls: new Map(), refs: [] };
}

/** Collects bound identifier names from a `const`/`let`/param/catch pattern using O(1) bracket lookups. */
function parseBindingPattern(
	tokens: readonly Token[],
	matchClose: Int32Array,
	startIdx: number,
	names: { name: string; line: number; idx: number }[],
): number {
	const t = tokens[startIdx];
	if (!t) return startIdx;
	if (t.kind === "id" && !JS_KEYWORDS.has(t.text)) {
		names.push({ name: t.text, line: t.line, idx: startIdx });
		return startIdx + 1;
	}
	if (t.kind === "punct" && t.text === "{") {
		const end =
			matchClose[startIdx] !== undefined && matchClose[startIdx]! >= 0 ? matchClose[startIdx]! : tokens.length - 1;
		let k = startIdx + 1;
		while (k < end) {
			const cur = tokens[k]!;
			if (cur.kind === "punct" && (cur.text === "," || cur.text === "...")) {
				k++;
				continue;
			}
			if (cur.kind === "id" && !JS_KEYWORDS.has(cur.text)) {
				const next = tokens[k + 1];
				if (next?.kind === "punct" && next.text === ":") {
					k = parseBindingPattern(tokens, matchClose, k + 2, names);
				} else {
					names.push({ name: cur.text, line: cur.line, idx: k });
					k++;
				}
				k = skipDefaultInitializer(tokens, k, end);
				continue;
			}
			k++;
		}
		return end + 1;
	}
	if (t.kind === "punct" && t.text === "[") {
		const end =
			matchClose[startIdx] !== undefined && matchClose[startIdx]! >= 0 ? matchClose[startIdx]! : tokens.length - 1;
		let k = startIdx + 1;
		while (k < end) {
			const cur = tokens[k]!;
			if (cur.kind === "punct" && (cur.text === "," || cur.text === "...")) {
				k++;
				continue;
			}
			const nextK = parseBindingPattern(tokens, matchClose, k, names);
			k = nextK > k ? nextK : k + 1;
			k = skipDefaultInitializer(tokens, k, end);
		}
		return end + 1;
	}
	return startIdx;
}

/** Extracts parameter binding names from `(params)` between `openP + 1 .. closeP - 1`. */
function extractParamNames(
	tokens: readonly Token[],
	matchClose: Int32Array,
	openP: number,
	closeP: number,
): Set<string> {
	const params = new Set<string>();
	let j = openP + 1;
	while (j < closeP) {
		const cur = tokens[j]!;
		if (cur.kind === "punct" && (cur.text === "," || cur.text === "...")) {
			j++;
			continue;
		}
		const found: { name: string; line: number; idx: number }[] = [];
		const nextJ = parseBindingPattern(tokens, matchClose, j, found);
		for (const f of found) params.add(f.name);
		j = nextJ > j ? nextJ : j + 1;
		j = skipDefaultInitializer(tokens, j, closeP);
	}
	return params;
}

/** Finds end of a single expression (with ASI newline boundary support) starting at `startIdx`. */
function scanExpressionEnd(tokens: readonly Token[], startIdx: number): number {
	let d = 0;
	let j = startIdx;
	while (j < tokens.length) {
		const pt = tokens[j]!;
		if (pt.kind === "punct") {
			if (pt.text === "(" || pt.text === "[" || pt.text === "{") d++;
			else if (pt.text === ")" || pt.text === "]" || pt.text === "}") {
				if (d === 0) break;
				d--;
			} else if ((pt.text === "," || pt.text === ";") && d === 0) {
				break;
			}
		} else if (d === 0 && j > startIdx && pt.line > tokens[j - 1]!.line) {
			const prevTok = tokens[j - 1]!;
			const prevEndsExpr =
				prevTok.kind === "id" ||
				prevTok.kind === "num" ||
				prevTok.kind === "str" ||
				prevTok.text === ")" ||
				prevTok.text === "]" ||
				prevTok.text === "}" ||
				prevTok.text === "++" ||
				prevTok.text === "--";
			if (prevEndsExpr && (pt.kind === "id" || pt.text === "}")) break;
		}
		j++;
	}
	return j;
}

/** O(N) Temporal Dead Zone detector across blocks, sync `.forEach`/`.map` callbacks, arrows, and class methods. */
export function detectTdzDefects(code: string, baseLine = 1): readonly ScriptDefect[] {
	const tokens = tokenizeJs(code, baseLine);
	const matchClose = buildMatchCloseTable(tokens);
	const allScopes: Scope[] = [];
	const root = makeScope(null, false);
	allScopes.push(root);

	// O(N) single-pass marking of synchronous HOF calls `.forEach(`, `.map(`, etc.
	const syncCallParens = new Set<number>();
	for (let k = 0; k < tokens.length - 2; k++) {
		const prev = tokens[k]!;
		const id = tokens[k + 1]!;
		const paren = tokens[k + 2]!;
		if (
			prev.kind === "punct" &&
			(prev.text === "." || prev.text === "?.") &&
			id.kind === "id" &&
			SYNC_HOF_NAMES.has(id.text) &&
			paren.kind === "punct" &&
			paren.text === "(" &&
			matchClose[k + 2]! >= 0
		) {
			syncCallParens.add(k + 2);
		}
	}

	const parenStack: { readonly openIdx: number; readonly syncHof: boolean; readonly braceDepth: number }[] = [];
	const braceStack: { readonly isBlock: boolean; readonly prevScope: Scope }[] = [];
	let current = root;
	let pendingFnBlock: { readonly deferred: boolean; readonly params: Set<string> } | null = null;
	// Pending expression-body synchronous arrow or braceless `for` scope to pop at `endIdx`
	const exprScopePops: { readonly endIdx: number; readonly prevScope: Scope }[] = [];
	const paramShadows = new WeakMap<Scope, Set<string>>();
	let skipForBindingUntil = -1;
	let pendingForShadows: Set<string> | null = null;
	const skippedForHeaders = new Set<number>();

	// Only treat a function/arrow as synchronous when it is a DIRECT callback arg of a sync HOF
	// (same brace depth as when the sync HOF `(` opened — NOT nested inside a body or outer arrow!).
	const isInsideSyncHofCall = (): boolean => {
		const top = parenStack.at(-1);
		return top?.syncHof === true && braceStack.length === top.braceDepth;
	};

	const isObjectLiteralOpen = (idx: number): boolean => {
		const prev = tokens[idx - 1];
		if (!prev) return false;
		if (prev.kind === "punct") {
			if (prev.text === "=>") return false;
			if (prev.text === ")" || prev.text === ";" || prev.text === "{" || prev.text === "}") return false;
			// Only treat `:` as opening an object literal inside an object literal (not `case 1: { ... }` or `default: { ... }`!)
			if (prev.text === ":") {
				return braceStack.at(-1)?.isBlock === false;
			}
			return OBJ_OPEN_PREV_PUNCT.has(prev.text);
		}
		if (prev.kind === "id") return prev.text === "return" || prev.text === "throw" || prev.text === "yield";
		return false;
	};

	const handleArrowBody = (arrowIdx: number, params: Set<string>): number => {
		const deferred = !isInsideSyncHofCall();
		if (tokens[arrowIdx + 1]?.text === "{") {
			pendingFnBlock = { deferred, params };
			return arrowIdx;
		}
		const exprEnd = scanExpressionEnd(tokens, arrowIdx + 1);
		if (deferred) {
			// Skip deferred expression body cleanly (respecting ASI newline boundaries!)
			return Math.max(arrowIdx, exprEnd - 1);
		}
		// Synchronous expression-body arrow (e.g. `items.forEach(p => use(p))`): push scoped paramShadows!
		const next = makeScope(current, false);
		paramShadows.set(next, params);
		allScopes.push(next);
		exprScopePops.push({ endIdx: exprEnd, prevScope: current });
		current = next;
		return arrowIdx;
	};

	for (let k = 0; k < tokens.length; k++) {
		while (exprScopePops.length > 0 && k >= exprScopePops.at(-1)!.endIdx) {
			current = exprScopePops.pop()!.prevScope;
		}

		const t = tokens[k]!;

		// Handle `for (` header: collect all loop-scoped `let`/`const` bindings, keep RHS/condition/iterable refs active,
		// and support both braced `{ ... }` AND braceless single-statement `for (...) stmt;` without leaking shadows!
		if (t.kind === "id" && t.text === "for" && tokens[k + 1]?.text === "(" && matchClose[k + 1]! >= 0) {
			const closeP = matchClose[k + 1]!;
			const loopShadows = new Set<string>();
			for (let j = k + 2; j < closeP; j++) {
				if (tokens[j]!.kind === "id" && (tokens[j]!.text === "let" || tokens[j]!.text === "const")) {
					let cur = j + 1;
					while (cur < closeP) {
						const bound: { name: string; line: number; idx: number }[] = [];
						const afterPat = parseBindingPattern(tokens, matchClose, cur, bound);
						if (bound.length === 0) break;
						for (const b of bound) {
							loopShadows.add(b.name);
							skippedForHeaders.add(b.idx);
						}
						const initEnd = skipDefaultInitializer(tokens, afterPat, closeP);
						if (tokens[initEnd]?.text === ",") {
							cur = initEnd + 1;
							continue;
						}
						break;
					}
					skipForBindingUntil = closeP;
					break;
				}
			}
			if (loopShadows.size > 0) {
				if (tokens[closeP + 1]?.text === "{") {
					// Shadow loop variables inside BOTH the `for (...)` header (cond/update) AND the `{ ... }` body!
					const hdrScope = makeScope(current, false);
					paramShadows.set(hdrScope, loopShadows);
					allScopes.push(hdrScope);
					exprScopePops.push({ endIdx: closeP + 1, prevScope: current });
					current = hdrScope;
					pendingForShadows = loopShadows;
				} else {
					// Braceless `for (...) stmt;`: scope loopShadows strictly until the end of the single statement
					const stmtEnd = scanExpressionEnd(tokens, closeP + 1);
					const next = makeScope(current, false);
					paramShadows.set(next, loopShadows);
					allScopes.push(next);
					exprScopePops.push({ endIdx: stmtEnd + 1, prevScope: current });
					current = next;
				}
			}
			continue;
		}

		// Handle `class [Name] [extends Base] { ... }` ONLY when real class keyword (never `o.class` or `{ class: 1 }`)
		if (
			t.kind === "id" &&
			t.text === "class" &&
			tokens[k - 1]?.text !== "." &&
			tokens[k - 1]?.text !== "?." &&
			tokens[k + 1]?.text !== ":" &&
			tokens[k + 1]?.text !== ";" &&
			tokens[k + 1]?.text !== "," &&
			tokens[k + 1]?.text !== ")" &&
			tokens[k + 1]?.text !== "]"
		) {
			const nextTok = tokens[k + 1];
			if (nextTok && (nextTok.kind === "id" || nextTok.text === "{")) {
				let p = k + 1;
				const limit = Math.min(tokens.length, k + 64);
				while (p < limit && tokens[p]!.text !== "{" && tokens[p]!.text !== ";") {
					if ((tokens[p]!.text === "(" || tokens[p]!.text === "[") && matchClose[p]! >= 0) {
						p = matchClose[p]! + 1;
						continue;
					}
					p++;
				}
				if (p < limit && tokens[p]?.text === "{") {
					pendingFnBlock = { deferred: true, params: new Set() };
					k = p - 1;
				}
			}
			continue;
		}

		// Handle `try { ... } catch (err) {` — ONLY after `}` so `{ catch(fn) { ... } }` object methods stay deferred!
		if (
			t.kind === "id" &&
			t.text === "catch" &&
			tokens[k - 1]?.text === "}" &&
			tokens[k + 1]?.text === "(" &&
			matchClose[k + 1]! >= 0
		) {
			const closeP = matchClose[k + 1]!;
			const bound: { name: string; line: number; idx: number }[] = [];
			parseBindingPattern(tokens, matchClose, k + 2, bound);
			const shadows = new Set(bound.map((b) => b.name));
			if (tokens[closeP + 1]?.text === "{") {
				pendingFnBlock = { deferred: false, params: shadows };
			}
			k = closeP;
			continue;
		}

		// Handle `function [name](params) {`
		if (t.kind === "id" && t.text === "function") {
			let p = k + 1;
			if (tokens[p]?.text === "*") p++;
			if (tokens[p]?.kind === "id") p++;
			if (tokens[p]?.text === "(" && matchClose[p]! >= 0) {
				const closeP = matchClose[p]!;
				const params = extractParamNames(tokens, matchClose, p, closeP);
				pendingFnBlock = { deferred: !isInsideSyncHofCall(), params };
				k = closeP;
				continue;
			}
		}

		// Handle class / object method definitions: `methodName(params) {` AND computed `[expr](params) {`
		if (
			((t.kind === "id" && !CONTROL_PAREN_KW.has(t.text)) || (t.kind === "punct" && t.text === "]")) &&
			tokens[k + 1]?.text === "(" &&
			matchClose[k + 1]! >= 0 &&
			tokens[k - 1]?.text !== "." &&
			tokens[k - 1]?.text !== "?." &&
			tokens[k - 1]?.text !== "new"
		) {
			const closeP = matchClose[k + 1]!;
			if (tokens[closeP + 1]?.text === "{") {
				const params = extractParamNames(tokens, matchClose, k + 1, closeP);
				pendingFnBlock = { deferred: true, params };
				k = closeP;
				continue;
			}
		}

		// Handle parenthesized arrow function `(a, b) =>` BEFORE scanning params so params are NEVER recorded as outer refs!
		if (t.kind === "punct" && t.text === "(" && matchClose[k]! >= 0) {
			const closeP = matchClose[k]!;
			if (tokens[closeP + 1]?.text === "=>") {
				const params = extractParamNames(tokens, matchClose, k, closeP);
				k = handleArrowBody(closeP + 1, params);
				continue;
			}
			parenStack.push({ openIdx: k, syncHof: syncCallParens.has(k), braceDepth: braceStack.length });
			continue;
		}
		if (t.kind === "punct" && t.text === ")") {
			parenStack.pop();
			continue;
		}

		// Handle single-param arrow function `p =>`
		if (t.kind === "punct" && t.text === "=>") {
			const params = new Set<string>();
			const prev = tokens[k - 1];
			if (prev?.kind === "id" && !JS_KEYWORDS.has(prev.text)) params.add(prev.text);
			k = handleArrowBody(k, params);
			continue;
		}

		if (t.kind === "punct" && t.text === "{") {
			if (pendingFnBlock !== null) {
				const next = makeScope(current, pendingFnBlock.deferred);
				paramShadows.set(next, pendingFnBlock.params);
				allScopes.push(next);
				braceStack.push({ isBlock: true, prevScope: current });
				current = next;
				pendingFnBlock = null;
			} else if (isObjectLiteralOpen(k)) {
				braceStack.push({ isBlock: false, prevScope: current });
			} else {
				const next = makeScope(current, false);
				if (pendingForShadows !== null) {
					paramShadows.set(next, pendingForShadows);
					pendingForShadows = null;
				}
				allScopes.push(next);
				braceStack.push({ isBlock: true, prevScope: current });
				current = next;
			}
			continue;
		}
		if (t.kind === "punct" && t.text === "}") {
			const popped = braceStack.pop();
			if (popped?.isBlock) current = popped.prevScope;
			continue;
		}

		// Handle `const` / `let` declaration in current block scope (outside `for (...)` headers)
		if (t.kind === "id" && (t.text === "const" || t.text === "let") && k > skipForBindingUntil) {
			let cur = k + 1;
			while (cur < tokens.length) {
				const bound: { name: string; line: number; idx: number }[] = [];
				const afterPat = parseBindingPattern(tokens, matchClose, cur, bound);
				if (bound.length === 0) break;
				let initStart = afterPat;
				let initEnd = afterPat;
				if (tokens[afterPat]?.text === "=") {
					initStart = afterPat + 1;
					initEnd = scanExpressionEnd(tokens, afterPat + 1);
				}
				for (const b of bound) {
					if (!current.decls.has(b.name)) {
						current.decls.set(b.name, {
							declTokenIdx: b.idx,
							declLine: b.line,
							initStartIdx: initStart,
							initEndIdx: initEnd,
						});
					}
				}
				if (tokens[initEnd]?.text === ",") {
					cur = initEnd + 1;
					continue;
				}
				break;
			}
			continue;
		}

		// Record identifier references in value position
		if (t.kind === "id" && !JS_KEYWORDS.has(t.text)) {
			if (skippedForHeaders.has(k)) continue;
			const prev = tokens[k - 1];
			const next = tokens[k + 1];
			if (prev?.kind === "punct" && (prev.text === "." || prev.text === "?.")) continue;
			if (prev?.kind === "id" && (prev.text === "break" || prev.text === "continue")) continue;
			if (
				next?.kind === "punct" &&
				next.text === ":" &&
				(prev?.text === "{" ||
					prev?.text === "}" ||
					prev?.text === ";" ||
					prev?.text === "," ||
					braceStack.at(-1)?.isBlock === false)
			) {
				continue;
			}
			if (next?.kind === "punct" && next.text === "=>") continue;
			if (
				prev?.kind === "id" &&
				(prev.text === "class" || prev.text === "var" || prev.text === "const" || prev.text === "let")
			) {
				continue;
			}
			current.refs.push({ name: t.text, tokenIdx: k, line: t.line });
		}
	}

	// Second pass: resolve each reference strictly against its INNERMOST lexically binding scope!
	const defects: ScriptDefect[] = [];
	const seen = new Set<string>();
	for (const scope of allScopes) {
		for (const ref of scope.refs) {
			let s: Scope | null = scope;
			while (s !== null) {
				if (paramShadows.get(s)?.has(ref.name)) break;
				const decl = s.decls.get(ref.name);
				if (decl !== undefined) {
					const beforeDecl = ref.tokenIdx < decl.declTokenIdx;
					const insideOwnInit = ref.tokenIdx >= decl.initStartIdx && ref.tokenIdx < decl.initEndIdx;
					if (beforeDecl || insideOwnInit) {
						const key = `${ref.name}@${ref.line}->${decl.declLine}`;
						if (!seen.has(key)) {
							seen.add(key);
							defects.push({
								kind: "tdz",
								line: ref.line,
								message: `Temporal Dead Zone bug: "${ref.name}" is used on line ${ref.line} before its const/let declaration on line ${decl.declLine}. Move the declaration above line ${ref.line}.`,
							});
						}
					}
					break;
				}
				if (s.deferred) break;
				s = s.parent;
			}
		}
	}
	return defects;
}

/** Detects known sprite-sheet slicing and double-flip bugs (e.g. Ninja Adventure 16x28 or outer ctx.scale(-1,1) around GameKit.drawActor). */
function detectSpriteSlicingDefects(html: string): readonly ScriptDefect[] {
	const defects: ScriptDefect[] = [];
	if (/ninja-adventure\/content\/character\/[^"'`\s]+\/sprite\.png/i.test(html)) {
		const m = /\b(?:fh|frameH|frameHeight|cellH)\s*=\s*28\b/.exec(html);
		if (m) {
			const line = html.slice(0, m.index).split("\n").length;
			defects.push({
				kind: "sprite-slicing",
				line,
				message: `Broken Ninja Adventure sprite-sheet slicing on line ${line}: sprite.png is 64x112 (4 direction columns x 7 rows of 16x16 frames), NOT 16x28. Use fw = 16, fh = 16 with col = direction (0..3) and row = walkFrame (0..3).`,
			});
		}
	}
	if (/GameKit\.drawActor\s*\(/.test(html)) {
		const lines = html.split("\n");
		for (let i = 0; i < lines.length; i++) {
			if (!/GameKit\.drawActor\s*\(/.test(lines[i]!)) continue;
			const start = Math.max(0, i - 12);
			let closedBlocks = 0;
			for (let j = i - 1; j >= start; j--) {
				const ln = lines[j]!;
				const restores = (ln.match(/\.restore\s*\(\s*\)/g) ?? []).length;
				const saves = (ln.match(/\.save\s*\(\s*\)/g) ?? []).length;
				if (restores > 0) closedBlocks += restores;
				if (closedBlocks === 0 && /\.scale\s*\(\s*-1\s*,\s*1\s*\)/.test(ln)) {
					defects.push({
						kind: "sprite-slicing",
						line: i + 1,
						message: `Double horizontal flip near line ${i + 1}: GameKit.drawActor() already flips sprites via actor.facing / { facing }. Remove the outer ctx.scale(-1, 1) on line ${j + 1} so left-facing characters do not moonwalk backwards.`,
					});
					break;
				}
				if (saves > 0) closedBlocks = Math.max(0, closedBlocks - saves);
			}
		}
	}
	return defects;
}

/** Isomorphic (browser + server) static HTML5 game script defect detector (unclosed scripts, TDZ, sprite-slicing). */
export function detectHtmlScriptDefects(html: string): readonly ScriptDefect[] {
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
	for (const { code, startLine } of extractInlineScripts(html)) {
		defects.push(...detectTdzDefects(code, startLine));
	}
	defects.push(...detectSpriteSlicingDefects(html));
	return defects;
}
