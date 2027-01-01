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

import {
	extractForeignScriptParts,
	findScriptEnd,
	findTagEnd,
	HtmlForeignContext,
	isExecutableScriptType,
	isJsSpace,
	isSelfClosingTag,
	isTagNameBoundary,
	parseScriptType,
	readJsIdentifier,
	readTagAttr,
	skipHtmlComment,
	skipHtmlTagOrMarkup,
	skipRawHtmlElement,
	toAsciiLower,
} from "./audit.ts";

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
	"==",
	"===",
	"!=",
	"!==",
	"+=",
	"-=",
	"*=",
	"/=",
	"%=",
	"&&=",
	"||=",
	"??=",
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
	"**",
	"/",
	"%",
	"<",
	"<=",
	">",
	">=",
	"<<",
	">>",
	">>>",
	"=>",
	"...",
]);

const REGEX_PREV_KW = new Set([
	"return",
	"throw",
	"case",
	"in",
	"typeof",
	"void",
	"delete",
	"new",
	"else",
	"yield",
	"do",
	"instanceof",
	"extends",
]);

const EXPR_OPEN_KW = new Set([
	"return",
	"throw",
	"yield",
	"in",
	"typeof",
	"void",
	"delete",
	"new",
	"instanceof",
	"default",
	"extends",
]);

const EXPR_OPEN_PUNCT = new Set([
	"=",
	"==",
	"===",
	"!=",
	"!==",
	"+=",
	"-=",
	"*=",
	"/=",
	"%=",
	"&&=",
	"||=",
	"??=",
	"(",
	"[",
	",",
	"?",
	"!",
	"~",
	"+",
	"-",
	"*",
	"**",
	"/",
	"%",
	"&",
	"|",
	"&&",
	"||",
	"??",
	"^",
	"<",
	"<=",
	">",
	">=",
	"<<",
	">>",
	">>>",
	"=>",
	"...",
]);

function isJsLineTerminator(code: number): boolean {
	return code === 10 || code === 13 || code === 0x2028 || code === 0x2029;
}
const OBJ_OPEN_PREV_PUNCT = new Set([
	"=",
	"==",
	"===",
	"!=",
	"!==",
	"+=",
	"-=",
	"*=",
	"/=",
	"%=",
	"&&=",
	"||=",
	"??=",
	"(",
	"[",
	",",
	"?",
	"&&",
	"||",
	"??",
	"+",
]);

type InlineScriptBlock = {
	readonly code: string;
	readonly startLine: number;
	readonly isModule: boolean;
};

/**
 * Single-pass O(N) HTML `<script>` scanner sharing canonical quote-aware HTML5 helpers from `audit.ts`:
 * skips HTML comments (incl. `<!-->`, `<!--->`, `--!>`) and non-script raw blocks (`<style>`, `<textarea>`,
 * `<title>`, `<xmp>`) ONLY outside `<script>` bodies (preventing quadratic `<script ` ReDoS and bypasses).
 */
function scanHtmlScripts(html: string): {
	readonly blocks: readonly InlineScriptBlock[];
	readonly unclosedLine: number | null;
} {
	const blocks: InlineScriptBlock[] = [];
	const lower = toAsciiLower(html);
	const foreign = new HtmlForeignContext();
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

		// Skip HTML comments (incl. HTML5 abrupt-closing `<!-->` / `<!--->`) outside script/raw bodies
		if (lower.startsWith("<!--", pos)) {
			const commentEnd = skipHtmlComment(html, pos);
			if (commentEnd < 0) break;
			advanceTo(commentEnd);
			continue;
		}

		// Skip non-script raw/RCDATA elements (`<style>`, `<textarea>`, `<title>`, `<xmp>`) cleanly
		const rawEnd = skipRawHtmlElement(html, lower, pos, "script", foreign);
		if (rawEnd >= 0) {
			advanceTo(rawEnd);
			continue;
		}

		if (lower.startsWith("<script", pos) && isTagNameBoundary(lower.charCodeAt(pos + 7))) {
			const startLine = line;
			const openEnd = findTagEnd(html, pos);
			if (openEnd < 0) return { blocks, unclosedLine: startLine };
			const openTag = html.slice(pos, openEnd + 1);
			const inForeign = foreign.suppressHtmlRawTags;
			if (inForeign && isSelfClosingTag(openTag)) {
				advanceTo(openEnd + 1);
				continue;
			}
			// Find matching `</script` using canonical HTML5 §13.2.5.15–31 escaped/double-escaped state scanner
			const scriptEnd = findScriptEnd(html, lower, openEnd + 1, inForeign, foreign);
			if (scriptEnd === null) return { blocks, unclosedLine: startLine };

			const rawCode = html.slice(openEnd + 1, scriptEnd.closeStart);
			const srcAttr = inForeign
				? (readTagAttr(openTag, "href") ?? readTagAttr(openTag, "xlink:href"))
				: readTagAttr(openTag, "src");
			const hasExternalSrc = srcAttr !== null && srcAttr.trim() !== "";
			// Compute exact start line of `rawCode`
			let codeLine = startLine;
			for (let i = pos; i <= openEnd; i++) {
				if (html.charCodeAt(i) === 10) codeLine++;
			}
			if (inForeign) {
				const parts = extractForeignScriptParts(rawCode, foreign.currentForeignNamespace ?? "svg");
				if (!hasExternalSrc) {
					const rawType = parseScriptType(readTagAttr(openTag, "type"));
					const isModule = rawType === "module";
					const keep = isModule || isExecutableScriptType(rawType);
					if (keep && parts.directJs.trim()) {
						blocks.push({ code: parts.directJs, startLine: codeLine, isModule });
					}
				}
				for (const nested of parts.nestedScripts) {
					if (nested.code.trim()) {
						let nestedLine = codeLine;
						for (let i = 0; i < nested.offset && i < rawCode.length; i++) {
							if (rawCode.charCodeAt(i) === 10) nestedLine++;
						}
						blocks.push({ code: nested.code, startLine: nestedLine, isModule: nested.isModule });
					}
				}
			} else if (!hasExternalSrc) {
				const rawType = parseScriptType(readTagAttr(openTag, "type"));
				const isModule = rawType === "module";
				const keep = isModule || isExecutableScriptType(rawType);
				if (keep && rawCode.trim()) {
					blocks.push({ code: rawCode, startLine: codeLine, isModule });
				}
			}
			advanceTo(scriptEnd.closeEnd);
			continue;
		}

		// Skip non-script opening/closing tags & bogus comments quote-aware so `<div title="<script>...">` never false-positives
		const tag = skipHtmlTagOrMarkup(html, pos, foreign);
		if (tag !== null) {
			if (!tag.closed) break;
			advanceTo(tag.end);
			continue;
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

/** Lightweight JS tokenizer (comments, strings, template literals with `${}` interpolation, Unicode identifiers/escapes, contextual `of`/`await`, block-vs-expression `{}` regex literals, multi-char ops). */
function tokenizeJs(code: string, baseLine: number, isModule = false): Token[] {
	const tokens: Token[] = [];
	let i = 0;
	let line = baseLine;
	const n = code.length;
	const braceStack: {
		readonly isBlock: boolean;
		readonly isTemplate: boolean;
		readonly isClassBody: boolean;
		readonly inAsync: boolean;
		readonly classOuterInAsync: boolean;
		readonly parenDepth: number;
		readonly bracketDepth: number;
		readonly savedTernary: number;
	}[] = [];
	const parenStack: {
		readonly isCtrl: boolean;
		readonly isForHeader: boolean;
		readonly braceDepth: number;
		readonly bracketDepth: number;
		forHeaderAllowsOf: boolean;
		forHeaderHasDecl: boolean;
		readonly fnExpr: boolean;
		readonly fnAsync: boolean | null;
		readonly asyncArrowParen: boolean;
		readonly savedTernary: number;
	}[] = [];
	const bracketStack: {
		readonly isAsyncMethod: boolean;
		readonly restoreClassAsync: boolean;
		readonly braceDepth: number;
	}[] = [];
	const classBraceStack: {
		readonly isExpr: boolean;
		readonly parenDepth: number;
		readonly braceDepth: number;
		readonly bracketDepth: number;
	}[] = [];
	const exprArrowStack: {
		readonly inAsync: boolean;
		readonly parenDepth: number;
		readonly braceDepth: number;
		readonly bracketDepth: number;
		readonly ternaryDepth: number;
	}[] = [];
	let canRegex = true;
	let lastWord = "";
	let lastTok = "";
	let atLineStart = true;
	let sawNewline = false;
	let ternaryDepth = 0;
	let prevWasTernaryColon = false;
	let awaitingFnParen: "expr" | "decl" | null = null;
	let awaitingFnIsAsync = false;
	let lastClosedParenFnExpr = false;
	let lastClosedParenFnAsync: boolean | null = null;
	let lastClosedParenAsyncArrow = false;
	let wasExprBeforeAsync = false;
	let pendingAsyncNoNewline = false;
	let pendingAsyncStar = false;
	let pendingMethodOrArrowAsync = false;
	let pendingArrowAsync: boolean | null = null;
	let lastWasForOf = false;
	let lastWasAwaitOp = false;
	let prevWasForBeforeAwait = false;
	let lastStarWasClassGen = false;

	const currentInAsync = (): boolean => {
		const topArrow = exprArrowStack.at(-1);
		const topBrace = braceStack.at(-1);
		if (topArrow !== undefined && (topBrace === undefined || topArrow.braceDepth >= braceStack.length)) {
			return topArrow.inAsync;
		}
		if (
			topBrace?.isClassBody &&
			bracketStack.some((b) => b.restoreClassAsync && b.braceDepth === braceStack.length)
		) {
			return topBrace.classOuterInAsync;
		}
		return topBrace !== undefined ? topBrace.inAsync : isModule;
	};

	const popExpiredExprArrowsOnNewline = () => {
		if (!sawNewline || exprArrowStack.length === 0) return;
		const prevCanEndExpr =
			(lastTok === "id" && !lastWasForOf && !lastWasAwaitOp && !EXPR_OPEN_KW.has(lastWord)) ||
			lastTok === "num" ||
			lastTok === "str" ||
			lastTok === "regex" ||
			lastTok === ")" ||
			lastTok === "]" ||
			lastTok === "}" ||
			lastTok === "++" ||
			lastTok === "--";
		if (!prevCanEndExpr) return;
		while (exprArrowStack.length > 0) {
			const top = exprArrowStack.at(-1)!;
			if (
				parenStack.length === top.parenDepth &&
				braceStack.length === top.braceDepth &&
				bracketStack.length === top.bracketDepth
			) {
				exprArrowStack.pop();
			} else {
				break;
			}
		}
	};

	const enterNonBraceAfterArrow = () => {
		if (pendingArrowAsync !== null) {
			exprArrowStack.push({
				inAsync: pendingArrowAsync,
				parenDepth: parenStack.length,
				braceDepth: braceStack.length,
				bracketDepth: bracketStack.length,
				ternaryDepth,
			});
			pendingArrowAsync = null;
		}
	};

	const isExpressionStart = (tok: string, word: string, newlineSince: boolean): boolean => {
		if (tok === ":") {
			return prevWasTernaryColon || braceStack.at(-1)?.isBlock === false;
		}
		if (EXPR_OPEN_PUNCT.has(tok)) return true;
		if (lastWasForOf || lastWasAwaitOp) return true;
		if (word !== "" && EXPR_OPEN_KW.has(word)) {
			if ((word === "return" || word === "yield") && newlineSince) return false;
			return true;
		}
		return false;
	};

	const pushTok = (kind: TokenKind, text: string, tokLine: number, hasEscape = false) => {
		if (kind === "id") {
			popExpiredExprArrowsOnNewline();
			enterNonBraceAfterArrow();
			const isPrivateName = lastTok === "#";
			const isPropName = lastTok === "." || lastTok === "?." || isPrivateName;
			const prevWord = lastWord;
			const prevTok = lastTok;
			const hadNewline = sawNewline;
			const hadPendingAsync = pendingAsyncNoNewline;
			const hadPendingAsyncStar = pendingAsyncStar;
			const isAsyncPending = (hadPendingAsync && !hadNewline) || hadPendingAsyncStar;
			pendingAsyncNoNewline = false;
			pendingAsyncStar = false;
			pendingMethodOrArrowAsync = false;
			lastWasForOf = false;
			lastWasAwaitOp = false;
			prevWasForBeforeAwait = false;
			lastStarWasClassGen = false;
			if (isPropName || hasEscape) {
				if (isPropName) {
					awaitingFnParen = null;
					awaitingFnIsAsync = false;
				}
				if ((isPrivateName || (!isPropName && hasEscape)) && isAsyncPending) {
					pendingMethodOrArrowAsync = true;
				}
				lastWord = "";
				canRegex = false;
			} else {
				const topParen = parenStack.at(-1);
				if (
					topParen?.isForHeader === true &&
					topParen.forHeaderAllowsOf &&
					braceStack.length === topParen.braceDepth &&
					bracketStack.length === topParen.bracketDepth &&
					(text === "let" || text === "const" || text === "var")
				) {
					topParen.forHeaderHasDecl = true;
				}
				const isForOf =
					text === "of" &&
					topParen?.isForHeader === true &&
					topParen.forHeaderAllowsOf &&
					braceStack.length === topParen.braceDepth &&
					bracketStack.length === topParen.bracketDepth &&
					((prevTok === "id" &&
						prevWord !== "const" &&
						prevWord !== "let" &&
						prevWord !== "var" &&
						(prevWord !== "async" || topParen.forHeaderHasDecl)) ||
						prevTok === "]" ||
						prevTok === "}" ||
						prevTok === ")");
				const isAwaitOp = text === "await" && prevWord !== "for" && currentInAsync();
				if (isForOf) {
					topParen.forHeaderAllowsOf = false;
					lastWasForOf = true;
				} else if (
					text === "in" &&
					topParen?.isForHeader === true &&
					braceStack.length === topParen.braceDepth &&
					bracketStack.length === topParen.bracketDepth
				) {
					topParen.forHeaderAllowsOf = false;
				}
				if (isAwaitOp) {
					lastWasAwaitOp = true;
				}
				if (text === "await" && prevWord === "for") {
					prevWasForBeforeAwait = true;
				}
				const topBraceForMember = braceStack.at(-1);
				const isMemberNamePos =
					topBraceForMember?.isTemplate === false &&
					parenStack.length === topBraceForMember.parenDepth &&
					bracketStack.length === topBraceForMember.bracketDepth &&
					((!topBraceForMember.isBlock &&
						(prevTok === "{" ||
							prevTok === "," ||
							prevTok === "*" ||
							(prevTok === "id" && (prevWord === "get" || prevWord === "set" || prevWord === "async")))) ||
						(topBraceForMember.isClassBody &&
							(prevTok === "{" ||
								prevTok === ";" ||
								prevTok === "}" ||
								prevTok === "*" ||
								(prevTok === "id" &&
									(prevWord === "static" ||
										prevWord === "async" ||
										prevWord === "get" ||
										prevWord === "set")) ||
								(hadNewline && !isExpressionStart(prevTok, prevWord, hadNewline)))));
				if (text === "async") {
					wasExprBeforeAsync = isExpressionStart(prevTok, prevWord, hadNewline);
					awaitingFnParen = null;
					awaitingFnIsAsync = false;
					if (isAsyncPending) {
						pendingMethodOrArrowAsync = true;
					} else {
						pendingAsyncNoNewline = true;
					}
				} else if (text === "function" && !hadPendingAsyncStar) {
					const isAsyncFn = prevWord === "async" && !hadNewline;
					const isExpr = isAsyncFn ? wasExprBeforeAsync : isExpressionStart(prevTok, prevWord, hadNewline);
					awaitingFnParen = isExpr ? "expr" : "decl";
					awaitingFnIsAsync = isAsyncFn;
				} else if (text === "class" && !isMemberNamePos) {
					const isExpr = isExpressionStart(prevTok, prevWord, hadNewline);
					classBraceStack.push({
						isExpr,
						parenDepth: parenStack.length,
						braceDepth: braceStack.length,
						bracketDepth: bracketStack.length,
					});
					awaitingFnParen = null;
					awaitingFnIsAsync = false;
				} else if (awaitingFnParen !== null) {
					// Keep awaitingFnParen & awaitingFnIsAsync across optional function name identifier (`function foo(...)`)
				} else {
					awaitingFnParen = null;
					awaitingFnIsAsync = false;
					if (isAsyncPending) {
						pendingMethodOrArrowAsync = true;
					}
				}
				lastWord = text;
				canRegex = isForOf || isAwaitOp || REGEX_PREV_KW.has(text);
			}
			lastTok = "id";
			prevWasTernaryColon = false;
			lastClosedParenFnExpr = false;
			lastClosedParenFnAsync = null;
			lastClosedParenAsyncArrow = false;
		} else if (kind === "str" || kind === "num") {
			popExpiredExprArrowsOnNewline();
			enterNonBraceAfterArrow();
			const isMethodKeyLit = kind === "num" || text.startsWith('"') || text.startsWith("'");
			const isAsyncKeyLit = isMethodKeyLit && ((pendingAsyncNoNewline && !sawNewline) || pendingAsyncStar);
			canRegex = false;
			lastWord = "";
			lastTok = isMethodKeyLit ? kind : "regex";
			prevWasTernaryColon = false;
			awaitingFnParen = null;
			awaitingFnIsAsync = false;
			lastClosedParenFnExpr = false;
			lastClosedParenFnAsync = null;
			lastClosedParenAsyncArrow = false;
			pendingAsyncNoNewline = false;
			pendingAsyncStar = false;
			pendingMethodOrArrowAsync = isAsyncKeyLit;
			lastWasForOf = false;
			lastWasAwaitOp = false;
			prevWasForBeforeAwait = false;
			lastStarWasClassGen = false;
		} else if (text === "{") {
			popExpiredExprArrowsOnNewline();
			let isBlock = true;
			let isClassBody = false;
			const outerInAsync = currentInAsync();
			let nextInAsync = outerInAsync;
			if (pendingArrowAsync !== null) {
				isBlock = true;
				nextInAsync = pendingArrowAsync;
				pendingArrowAsync = null;
			} else if (lastTok === ")" && lastClosedParenFnExpr) {
				isBlock = false;
				if (lastClosedParenFnAsync !== null) nextInAsync = lastClosedParenFnAsync;
			} else if (isExpressionStart(lastTok, lastWord, sawNewline)) {
				isBlock = false;
			} else if (lastTok === ")" && lastClosedParenFnAsync !== null) {
				isBlock = true;
				nextInAsync = lastClosedParenFnAsync;
			} else {
				const topCls = classBraceStack.at(-1);
				if (
					topCls !== undefined &&
					parenStack.length === topCls.parenDepth &&
					braceStack.length === topCls.braceDepth &&
					bracketStack.length === topCls.bracketDepth
				) {
					isBlock = !topCls.isExpr;
					isClassBody = true;
					nextInAsync = false;
					classBraceStack.pop();
				}
			}
			braceStack.push({
				isBlock,
				isTemplate: false,
				isClassBody,
				inAsync: nextInAsync,
				classOuterInAsync: isClassBody ? outerInAsync : false,
				parenDepth: parenStack.length,
				bracketDepth: bracketStack.length,
				savedTernary: ternaryDepth,
			});
			ternaryDepth = 0;
			canRegex = true;
			lastWord = "";
			lastTok = "{";
			prevWasTernaryColon = false;
			awaitingFnParen = null;
			awaitingFnIsAsync = false;
			lastClosedParenFnExpr = false;
			lastClosedParenFnAsync = null;
			lastClosedParenAsyncArrow = false;
			pendingAsyncNoNewline = false;
			pendingAsyncStar = false;
			pendingMethodOrArrowAsync = false;
			lastWasForOf = false;
			lastWasAwaitOp = false;
			prevWasForBeforeAwait = false;
			lastStarWasClassGen = false;
		} else if (text === "}") {
			const popped = braceStack.pop();
			if (popped !== undefined) ternaryDepth = popped.savedTernary;
			while (exprArrowStack.length > 0 && braceStack.length < exprArrowStack.at(-1)!.braceDepth) {
				exprArrowStack.pop();
			}
			while (
				classBraceStack.length > 0 &&
				(braceStack.length < classBraceStack.at(-1)!.braceDepth ||
					(braceStack.length === classBraceStack.at(-1)!.braceDepth &&
						(parenStack.length < classBraceStack.at(-1)!.parenDepth ||
							bracketStack.length < classBraceStack.at(-1)!.bracketDepth)))
			) {
				classBraceStack.pop();
			}
			canRegex = popped === undefined ? true : popped.isBlock;
			lastWord = "";
			lastTok = "}";
			prevWasTernaryColon = false;
			awaitingFnParen = null;
			awaitingFnIsAsync = false;
			lastClosedParenFnExpr = false;
			lastClosedParenFnAsync = null;
			lastClosedParenAsyncArrow = false;
			pendingAsyncNoNewline = false;
			pendingAsyncStar = false;
			pendingMethodOrArrowAsync = false;
			pendingArrowAsync = null;
			lastWasForOf = false;
			lastWasAwaitOp = false;
			prevWasForBeforeAwait = false;
			lastStarWasClassGen = false;
		} else if (text === "(") {
			popExpiredExprArrowsOnNewline();
			enterNonBraceAfterArrow();
			const isForHeader = lastWord === "for" || prevWasForBeforeAwait;
			const isCtrl = isForHeader || lastWord === "if" || lastWord === "while" || lastWord === "with";
			const isSwitchOrCatch = lastWord === "switch" || lastWord === "catch";
			const topBrace = braceStack.at(-1);
			const inMethodContainer = topBrace !== undefined && (!topBrace.isBlock || topBrace.isClassBody);
			const topCls = classBraceStack.at(-1);
			const hasPendingClassHeader =
				topCls !== undefined &&
				parenStack.length === topCls.parenDepth &&
				braceStack.length === topCls.braceDepth &&
				bracketStack.length === topCls.bracketDepth;
			let fnAsync: boolean | null = null;
			if (awaitingFnParen !== null) {
				fnAsync = awaitingFnIsAsync;
			} else if (
				inMethodContainer &&
				!hasPendingClassHeader &&
				!isCtrl &&
				!isSwitchOrCatch &&
				(lastTok === "id" || lastTok === "]" || lastTok === "str" || lastTok === "num")
			) {
				fnAsync = pendingMethodOrArrowAsync;
			}
			const asyncArrowParen = lastWord === "async" && !sawNewline && awaitingFnParen === null;
			parenStack.push({
				isCtrl,
				isForHeader,
				braceDepth: braceStack.length,
				bracketDepth: bracketStack.length,
				forHeaderAllowsOf: isForHeader,
				forHeaderHasDecl: false,
				fnExpr: awaitingFnParen === "expr",
				fnAsync,
				asyncArrowParen,
				savedTernary: ternaryDepth,
			});
			ternaryDepth = 0;
			awaitingFnParen = null;
			awaitingFnIsAsync = false;
			pendingAsyncNoNewline = false;
			pendingAsyncStar = false;
			pendingMethodOrArrowAsync = false;
			lastWasForOf = false;
			lastWasAwaitOp = false;
			prevWasForBeforeAwait = false;
			lastStarWasClassGen = false;
			lastWord = "";
			lastTok = "(";
			canRegex = true;
			prevWasTernaryColon = false;
			lastClosedParenFnExpr = false;
			lastClosedParenFnAsync = null;
			lastClosedParenAsyncArrow = false;
		} else if (text === ")") {
			const popped = parenStack.pop();
			if (popped !== undefined) ternaryDepth = popped.savedTernary;
			while (exprArrowStack.length > 0 && parenStack.length < exprArrowStack.at(-1)!.parenDepth) {
				exprArrowStack.pop();
			}
			while (classBraceStack.length > 0 && parenStack.length < classBraceStack.at(-1)!.parenDepth) {
				classBraceStack.pop();
			}
			lastWord = "";
			lastTok = ")";
			canRegex = popped?.isCtrl === true;
			lastClosedParenFnExpr = popped?.fnExpr === true;
			lastClosedParenFnAsync = popped?.fnAsync ?? null;
			lastClosedParenAsyncArrow = popped?.asyncArrowParen === true;
			prevWasTernaryColon = false;
			awaitingFnParen = null;
			awaitingFnIsAsync = false;
			pendingAsyncNoNewline = false;
			pendingAsyncStar = false;
			pendingMethodOrArrowAsync = false;
			lastWasForOf = false;
			lastWasAwaitOp = false;
			prevWasForBeforeAwait = false;
			lastStarWasClassGen = false;
		} else if (text === "=>") {
			const arrowIsAsync =
				lastTok === ")" ? lastClosedParenAsyncArrow : lastTok === "id" && pendingMethodOrArrowAsync;
			pendingArrowAsync = arrowIsAsync;
			lastWord = "";
			lastTok = "=>";
			canRegex = true;
			prevWasTernaryColon = false;
			awaitingFnParen = null;
			awaitingFnIsAsync = false;
			lastClosedParenFnExpr = false;
			lastClosedParenFnAsync = null;
			lastClosedParenAsyncArrow = false;
			pendingAsyncNoNewline = false;
			pendingAsyncStar = false;
			pendingMethodOrArrowAsync = false;
			lastWasForOf = false;
			lastWasAwaitOp = false;
			prevWasForBeforeAwait = false;
			lastStarWasClassGen = false;
		} else {
			const topBraceForStar = braceStack.at(-1);
			const isClassGenStar =
				text === "*" &&
				topBraceForStar?.isClassBody === true &&
				bracketStack.length === topBraceForStar.bracketDepth &&
				(lastTok === "{" ||
					lastTok === ";" ||
					lastTok === "}" ||
					(lastTok === "id" && (lastWord === "static" || lastWord === "async")) ||
					(sawNewline && !EXPR_OPEN_PUNCT.has(lastTok)));
			if (text === ";") {
				while (
					exprArrowStack.length > 0 &&
					parenStack.length <= exprArrowStack.at(-1)!.parenDepth &&
					braceStack.length <= exprArrowStack.at(-1)!.braceDepth &&
					bracketStack.length <= exprArrowStack.at(-1)!.bracketDepth
				) {
					exprArrowStack.pop();
				}
				while (
					classBraceStack.length > 0 &&
					braceStack.length <= classBraceStack.at(-1)!.braceDepth &&
					parenStack.length <= classBraceStack.at(-1)!.parenDepth &&
					bracketStack.length <= classBraceStack.at(-1)!.bracketDepth
				) {
					classBraceStack.pop();
				}
				const topParen = parenStack.at(-1);
				if (
					topParen?.isForHeader &&
					braceStack.length === topParen.braceDepth &&
					bracketStack.length === topParen.bracketDepth
				) {
					topParen.forHeaderAllowsOf = false;
				}
				ternaryDepth = 0;
			} else if (text === ",") {
				while (
					exprArrowStack.length > 0 &&
					parenStack.length === exprArrowStack.at(-1)!.parenDepth &&
					braceStack.length === exprArrowStack.at(-1)!.braceDepth &&
					bracketStack.length === exprArrowStack.at(-1)!.bracketDepth
				) {
					exprArrowStack.pop();
				}
				while (
					classBraceStack.length > 0 &&
					braceStack.length === classBraceStack.at(-1)!.braceDepth &&
					parenStack.length === classBraceStack.at(-1)!.parenDepth &&
					bracketStack.length === classBraceStack.at(-1)!.bracketDepth
				) {
					classBraceStack.pop();
				}
			} else if (text === "=") {
				while (
					classBraceStack.length > 0 &&
					braceStack.length === classBraceStack.at(-1)!.braceDepth &&
					parenStack.length === classBraceStack.at(-1)!.parenDepth &&
					bracketStack.length === classBraceStack.at(-1)!.bracketDepth
				) {
					classBraceStack.pop();
				}
				const topParen = parenStack.at(-1);
				if (
					topParen?.isForHeader &&
					braceStack.length === topParen.braceDepth &&
					bracketStack.length === topParen.bracketDepth
				) {
					topParen.forHeaderAllowsOf = false;
				}
			}
			if (text === "[") {
				popExpiredExprArrowsOnNewline();
				enterNonBraceAfterArrow();
				const topBrace = braceStack.at(-1);
				const isClassComputedKey =
					topBrace?.isClassBody === true &&
					bracketStack.length === topBrace.bracketDepth &&
					(lastTok === "{" ||
						lastTok === ";" ||
						lastTok === "}" ||
						(lastTok === "*" && lastStarWasClassGen) ||
						(lastTok === "id" &&
							(lastWord === "static" || lastWord === "async" || lastWord === "get" || lastWord === "set")) ||
						(sawNewline && !EXPR_OPEN_PUNCT.has(lastTok)));
				bracketStack.push({
					isAsyncMethod: (pendingAsyncNoNewline && !sawNewline) || pendingAsyncStar,
					restoreClassAsync: isClassComputedKey,
					braceDepth: braceStack.length,
				});
				pendingAsyncNoNewline = false;
				pendingAsyncStar = false;
				pendingMethodOrArrowAsync = false;
			} else if (text === "]") {
				pendingMethodOrArrowAsync = bracketStack.pop()?.isAsyncMethod === true;
				while (exprArrowStack.length > 0 && bracketStack.length < exprArrowStack.at(-1)!.bracketDepth) {
					exprArrowStack.pop();
				}
				while (classBraceStack.length > 0 && bracketStack.length < classBraceStack.at(-1)!.bracketDepth) {
					classBraceStack.pop();
				}
				pendingAsyncNoNewline = false;
				pendingAsyncStar = false;
			} else {
				if (text === "++" || text === "--" || text === "!" || text === "~") {
					popExpiredExprArrowsOnNewline();
				}
				enterNonBraceAfterArrow();
				if (text === "*") {
					pendingAsyncStar = pendingAsyncNoNewline && !sawNewline;
					pendingAsyncNoNewline = false;
				} else if (text === "#") {
					if (sawNewline) pendingAsyncNoNewline = false;
				} else {
					pendingAsyncNoNewline = false;
					pendingAsyncStar = false;
				}
				pendingMethodOrArrowAsync = false;
			}
			if (text === "?") {
				ternaryDepth++;
				prevWasTernaryColon = false;
			} else if (text === ":") {
				while (
					classBraceStack.length > 0 &&
					braceStack.length === classBraceStack.at(-1)!.braceDepth &&
					parenStack.length === classBraceStack.at(-1)!.parenDepth &&
					bracketStack.length === classBraceStack.at(-1)!.bracketDepth
				) {
					classBraceStack.pop();
				}
				if (ternaryDepth > 0) {
					ternaryDepth--;
					prevWasTernaryColon = true;
					while (exprArrowStack.length > 0) {
						const topArrow = exprArrowStack.at(-1)!;
						if (
							parenStack.length === topArrow.parenDepth &&
							braceStack.length === topArrow.braceDepth &&
							bracketStack.length === topArrow.bracketDepth &&
							ternaryDepth < topArrow.ternaryDepth
						) {
							exprArrowStack.pop();
						} else {
							break;
						}
					}
				} else {
					prevWasTernaryColon = false;
				}
			} else {
				prevWasTernaryColon = false;
			}
			if (text !== "*") {
				awaitingFnParen = null;
				awaitingFnIsAsync = false;
			}
			lastWord = "";
			lastTok = text;
			canRegex = REGEX_PREV_PUNCT.has(text);
			lastClosedParenFnExpr = false;
			lastClosedParenFnAsync = null;
			lastClosedParenAsyncArrow = false;
			lastWasForOf = false;
			lastWasAwaitOp = false;
			prevWasForBeforeAwait = false;
			lastStarWasClassGen = isClassGenStar;
		}
		atLineStart = false;
		sawNewline = false;
		tokens.push({ kind, text, line: tokLine });
	};

	const readTemplateChunk = () => {
		while (i < n) {
			const ch = code[i]!;
			const chCode = code.charCodeAt(i);
			if (ch === "\\") {
				const nextCode = code.charCodeAt(i + 1);
				if (isJsLineTerminator(nextCode)) {
					line++;
					i += nextCode === 13 && code.charCodeAt(i + 2) === 10 ? 3 : 2;
				} else {
					i += 2;
				}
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
				braceStack.push({
					isBlock: false,
					isTemplate: true,
					isClassBody: false,
					inAsync: currentInAsync(),
					classOuterInAsync: false,
					parenDepth: parenStack.length,
					bracketDepth: bracketStack.length,
					savedTernary: ternaryDepth,
				});
				ternaryDepth = 0;
				return;
			}
			if (isJsLineTerminator(chCode)) {
				line++;
				i += chCode === 13 && code.charCodeAt(i + 1) === 10 ? 2 : 1;
				continue;
			}
			i++;
		}
	};

	while (i < n) {
		const ch = code[i]!;
		const chCode = code.charCodeAt(i);
		if (isJsLineTerminator(chCode)) {
			line++;
			atLineStart = true;
			sawNewline = true;
			i += chCode === 13 && code.charCodeAt(i + 1) === 10 ? 2 : 1;
			continue;
		}
		if (isJsSpace(chCode)) {
			i++;
			continue;
		}
		if (ch === "/" && code[i + 1] === "/") {
			i += 2;
			while (i < n && !isJsLineTerminator(code.charCodeAt(i))) i++;
			continue;
		}
		if (ch === "<" && code.startsWith("<!--", i)) {
			i += 4;
			while (i < n && !isJsLineTerminator(code.charCodeAt(i))) i++;
			continue;
		}
		if (atLineStart && ch === "-" && code.startsWith("-->", i)) {
			i += 3;
			while (i < n && !isJsLineTerminator(code.charCodeAt(i))) i++;
			continue;
		}
		if (ch === "/" && code[i + 1] === "*") {
			i += 2;
			while (i < n && !(code[i] === "*" && code[i + 1] === "/")) {
				const bc = code.charCodeAt(i);
				if (isJsLineTerminator(bc)) {
					line++;
					atLineStart = true;
					sawNewline = true;
					i += bc === 13 && code.charCodeAt(i + 1) === 10 ? 2 : 1;
					continue;
				}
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
				const sc = code.charCodeAt(i);
				if (sc === 92) {
					const nextCode = code.charCodeAt(i + 1);
					if (isJsLineTerminator(nextCode)) {
						line++;
						i += nextCode === 13 && code.charCodeAt(i + 2) === 10 ? 3 : 2;
					} else {
						i += 2;
					}
					continue;
				}
				if (sc === 10 || sc === 13) break;
				if (sc === 0x2028 || sc === 0x2029) line++;
				i++;
			}
			if (i < n && code[i] === quote) i++;
			pushTok("str", `${quote}...${quote}`, startLine);
			continue;
		}
		if (ch === "`") {
			i++;
			readTemplateChunk();
			continue;
		}
		if (ch === "/" && canRegex) {
			const startLine = line;
			i++;
			let inClass = false;
			while (i < n) {
				const c = code[i]!;
				const rc = code.charCodeAt(i);
				if (c === "\\") {
					if (i + 1 < n && isJsLineTerminator(code.charCodeAt(i + 1))) break;
					i += 2;
					continue;
				}
				if (c === "[") inClass = true;
				else if (c === "]") inClass = false;
				else if (c === "/" && !inClass) {
					i++;
					while (i < n && /[a-z]/i.test(code[i]!)) i++;
					break;
				} else if (isJsLineTerminator(rc)) {
					break;
				}
				i++;
			}
			pushTok("str", "/.../", startLine);
			continue;
		}
		const ident = readJsIdentifier(code, i);
		if (ident !== null) {
			i = ident.end;
			pushTok("id", ident.word, line, ident.hasEscape);
			continue;
		}
		if (/[0-9]/.test(ch)) {
			const start = i;
			i++;
			while (i < n && /[0-9a-fA-FxXoObBn._eE]/.test(code[i]!)) i++;
			pushTok("num", code.slice(start, i), line);
			continue;
		}
		// Multi-char punctuators (3-char first so `!==`, `===`, `>>>`, `&&=`, `||=`, `??=`, `...` stay intact)
		const three = code.slice(i, i + 3);
		if (
			three === "===" ||
			three === "!==" ||
			three === ">>>" ||
			three === "&&=" ||
			three === "||=" ||
			three === "??=" ||
			three === "..."
		) {
			pushTok("punct", three, line);
			i += 3;
			continue;
		}
		const two = code.slice(i, i + 2);
		if (
			two === "=>" ||
			(two === "?." && !(code.charCodeAt(i + 2) >= 48 && code.charCodeAt(i + 2) <= 57)) ||
			two === "&&" ||
			two === "||" ||
			two === "??" ||
			two === "++" ||
			two === "--" ||
			two === "==" ||
			two === "!=" ||
			two === "<=" ||
			two === ">=" ||
			two === "**" ||
			two === "<<" ||
			two === ">>" ||
			two === "+=" ||
			two === "-=" ||
			two === "*=" ||
			two === "/=" ||
			two === "%="
		) {
			pushTok("punct", two, line);
			i += 2;
			continue;
		}
		if (ch === "}" && braceStack.at(-1)?.isTemplate) {
			const popped = braceStack.pop();
			if (popped !== undefined) ternaryDepth = popped.savedTernary;
			while (exprArrowStack.length > 0 && braceStack.length < exprArrowStack.at(-1)!.braceDepth) {
				exprArrowStack.pop();
			}
			while (classBraceStack.length > 0 && braceStack.length < classBraceStack.at(-1)!.braceDepth) {
				classBraceStack.pop();
			}
			i++;
			pushTok("punct", ")", line);
			readTemplateChunk();
			continue;
		}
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
	readonly isFunction: boolean;
	readonly decls: Map<
		string,
		{
			readonly declTokenIdx: number;
			readonly declLine: number;
			readonly initStartIdx: number;
			readonly initEndIdx: number;
			readonly kind: "var" | "class";
		}
	>;
	readonly refs: { readonly name: string; readonly tokenIdx: number; readonly line: number }[];
};

function makeScope(parent: Scope | null, deferred: boolean, isFunction = false): Scope {
	return { parent, deferred, isFunction, decls: new Map(), refs: [] };
}

/** Collects bound identifier names from a `const`/`let`/`var`/param/catch pattern using O(1) bracket lookups. */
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
			// Computed property key: `{ [KEY]: hp = 1 }` — `KEY` is a value expression, NOT a bound decl!
			if (cur.kind === "punct" && cur.text === "[" && matchClose[k]! >= 0 && matchClose[k]! < end) {
				k = matchClose[k]! + 1;
				if (tokens[k]?.kind === "punct" && tokens[k]?.text === ":") {
					k = parseBindingPattern(tokens, matchClose, k + 1, names);
				}
				k = skipDefaultInitializer(tokens, k, end);
				continue;
			}
			// Named, keyword (`default: val`, `class: cls`), string (`"a-b": val`), or numeric (`0: val`) property key
			if (cur.kind === "id" || cur.kind === "str" || cur.kind === "num") {
				const next = tokens[k + 1];
				if (next?.kind === "punct" && next.text === ":") {
					k = parseBindingPattern(tokens, matchClose, k + 2, names);
					k = skipDefaultInitializer(tokens, k, end);
					continue;
				}
				if (cur.kind === "id" && !JS_KEYWORDS.has(cur.text)) {
					names.push({ name: cur.text, line: cur.line, idx: k });
					k = skipDefaultInitializer(tokens, k + 1, end);
					continue;
				}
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

/** Finds end of a single expression (with ASI newline boundary support including unary/template/block starters). */
function scanExpressionEnd(tokens: readonly Token[], startIdx: number, stopAtComma = true): number {
	let d = 0;
	let ternary = 0;
	let j = startIdx;
	while (j < tokens.length) {
		const pt = tokens[j]!;
		if (d === 0 && j > startIdx && pt.line > tokens[j - 1]!.line) {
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
			if (prevEndsExpr) {
				const startsNewStmt =
					(pt.kind === "id" && pt.text !== "instanceof" && pt.text !== "in") ||
					pt.kind === "num" ||
					(pt.kind === "str" &&
						(pt.text !== "`...`" ||
							prevTok.kind === "num" ||
							prevTok.kind === "str" ||
							prevTok.text === "}" ||
							prevTok.text === "++" ||
							prevTok.text === "--")) ||
					(pt.kind === "punct" &&
						(pt.text === "++" || pt.text === "--" || pt.text === "!" || pt.text === "~" || pt.text === "{"));
				if (startsNewStmt) break;
			}
		}
		if (pt.kind === "punct") {
			if (pt.text === "(" || pt.text === "[" || pt.text === "{") d++;
			else if (pt.text === ")" || pt.text === "]" || pt.text === "}") {
				if (d === 0) break;
				d--;
			} else if (d === 0 && pt.text === "?") {
				ternary++;
			} else if (d === 0 && pt.text === ":") {
				if (ternary === 0) break;
				ternary--;
			} else if (d === 0 && (pt.text === ";" || (stopAtComma && pt.text === ","))) {
				break;
			}
		}
		j++;
	}
	return j;
}

/** O(N) Temporal Dead Zone detector across blocks, sync `.forEach`/`.map` callbacks, IIFEs, arrows, and classes. */
export function detectTdzDefects(code: string, baseLine = 1, isModule = false): readonly ScriptDefect[] {
	const tokens = tokenizeJs(code, baseLine, isModule);
	const matchClose = buildMatchCloseTable(tokens);
	const allScopes: Scope[] = [];
	const root = makeScope(null, false, true);
	allScopes.push(root);

	// O(N) single-pass marking of synchronous HOF calls `.forEach(`, `.map(`, etc. and synchronous IIFEs `(() => ...)()`
	const syncCallParens = new Set<number>();
	for (let k = 0; k < tokens.length; k++) {
		const t = tokens[k]!;
		if (
			k + 2 < tokens.length &&
			t.kind === "punct" &&
			(t.text === "." || t.text === "?.") &&
			tokens[k + 1]!.kind === "id" &&
			SYNC_HOF_NAMES.has(tokens[k + 1]!.text) &&
			tokens[k + 2]!.kind === "punct" &&
			tokens[k + 2]!.text === "(" &&
			matchClose[k + 2]! >= 0
		) {
			syncCallParens.add(k + 2);
		}
		// Synchronous IIFE wrapper: `((...) => ...)(...)`, `(x => ...)(...)`, `(function(...) { ... })(...)`
		if (t.kind === "punct" && t.text === "(" && matchClose[k]! >= 0) {
			const closeOuter = matchClose[k]!;
			if (tokens[closeOuter + 1]?.text === "(" && tokens[k + 1]?.text !== "async") {
				const inner = tokens[k + 1];
				const isSyncFn =
					inner?.text === "function" ||
					(inner?.text === "(" && matchClose[k + 1]! >= 0 && tokens[matchClose[k + 1]! + 1]?.text === "=>") ||
					(inner?.kind === "id" && !JS_KEYWORDS.has(inner.text) && tokens[k + 2]?.text === "=>");
				if (isSyncFn) syncCallParens.add(k);
			}
		}
	}

	const parenStack: {
		readonly openIdx: number;
		readonly syncHof: boolean;
		readonly braceDepth: number;
		readonly exprScopeDepth: number;
	}[] = [];
	const braceStack: { readonly isBlock: boolean; readonly isClassBody: boolean; readonly prevScope: Scope }[] = [];
	let current = root;
	let pendingFnBlock: {
		readonly deferred: boolean;
		readonly params: Set<string>;
		readonly isFunction: boolean;
	} | null = null;
	const classBodies = new Map<number, { readonly className: string | null }>();
	// Pending expression-body synchronous arrow or `for` scope to pop at `endIdx`
	const exprScopePops: { readonly endIdx: number; readonly prevScope: Scope }[] = [];
	const paramShadows = new WeakMap<Scope, Set<string>>();
	let skipForBindingUntil = -1;
	const skippedForHeaders = new Set<number>();

	const addShadow = (scope: Scope, name: string) => {
		let set = paramShadows.get(scope);
		if (set === undefined) {
			set = new Set();
			paramShadows.set(scope, set);
		}
		set.add(name);
	};

	const nearestFunctionScope = (scope: Scope): Scope => {
		let s: Scope = scope;
		while (!s.isFunction && s.parent !== null) s = s.parent;
		return s;
	};

	const isExpressionPrefix = (idx: number): boolean => {
		let prevIdx = idx - 1;
		if (tokens[prevIdx]?.kind === "id" && tokens[prevIdx]?.text === "async") prevIdx--;
		const prev = tokens[prevIdx];
		if (!prev) return false;
		if (prev.kind === "punct") {
			return (
				OBJ_OPEN_PREV_PUNCT.has(prev.text) ||
				prev.text === ":" ||
				prev.text === "!" ||
				prev.text === "~" ||
				prev.text === "=>"
			);
		}
		if (prev.kind === "id") {
			return (
				prev.text === "return" ||
				prev.text === "throw" ||
				prev.text === "yield" ||
				prev.text === "void" ||
				prev.text === "typeof" ||
				prev.text === "delete" ||
				prev.text === "await" ||
				prev.text === "export" ||
				prev.text === "default"
			);
		}
		return false;
	};

	// Only treat a function/arrow as synchronous when it is a DIRECT callback arg of a sync HOF or sync IIFE
	// (same brace depth AND same exprScopePops depth as when the sync `(` opened — NOT nested inside an outer arrow!).
	const isInsideSyncHofCall = (): boolean => {
		const top = parenStack.at(-1);
		return (
			top?.syncHof === true && braceStack.length === top.braceDepth && exprScopePops.length === top.exprScopeDepth
		);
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
			pendingFnBlock = { deferred, params, isFunction: true };
			return arrowIdx;
		}
		const exprEnd = scanExpressionEnd(tokens, arrowIdx + 1);
		if (deferred) {
			// Skip deferred expression body cleanly (respecting ASI newline boundaries!)
			return Math.max(arrowIdx, exprEnd - 1);
		}
		// Synchronous expression-body arrow (e.g. `items.forEach(p => use(p))`): push scoped paramShadows!
		const next = makeScope(current, false, true);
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

		// Inside a class body `{ ... }`: handle `static` blocks/fields (synchronous!) vs deferred instance fields
		if (braceStack.at(-1)?.isClassBody === true && pendingFnBlock === null) {
			const prev = tokens[k - 1];
			const atMemberStart =
				prev?.text === "{" ||
				prev?.text === "}" ||
				prev?.text === ";" ||
				(prev !== undefined && t.line > prev.line);
			if (atMemberStart) {
				if (t.kind === "id" && t.text === "static") {
					if (tokens[k + 1]?.text === "{") {
						// `static { ... }` runs synchronously during class evaluation
						pendingFnBlock = { deferred: false, params: new Set(), isFunction: true };
						continue;
					}
					// `static field = expr` (not a method `static foo(` / `static async foo(` / `static get foo(`)
					const fTok = tokens[k + 1];
					if (
						fTok?.kind === "id" &&
						fTok.text !== "async" &&
						fTok.text !== "get" &&
						fTok.text !== "set" &&
						tokens[k + 2]?.text !== "("
					) {
						// Skip recording field name `fTok` as a value ref; let RHS after `=` scan synchronously!
						k = k + 1;
						continue;
					}
					continue;
				}
				// Non-static instance field `hp = expr;` (deferred until `new Class()`) — skip field name & initializer
				if (
					t.kind === "id" &&
					t.text !== "async" &&
					t.text !== "get" &&
					t.text !== "set" &&
					t.text !== "constructor" &&
					tokens[k + 1]?.text !== "("
				) {
					if (tokens[k + 1]?.text === "=") {
						const end = scanExpressionEnd(tokens, k + 2, false);
						k = Math.max(k + 1, end - 1);
					}
					continue;
				}
			}
		}

		// Handle `for (` header: lexical `let`/`const` bindings use `forScope.decls` so `for (const x of x)`
		// and `for (let i = i; ...)` catch self-TDZ while properly shadowing outer vars in cond/update/body!
		if (t.kind === "id" && t.text === "for" && tokens[k + 1]?.text === "(" && matchClose[k + 1]! >= 0) {
			const closeP = matchClose[k + 1]!;
			// Determine end of the `for` statement (braced `{ ... }` or single braceless statement)
			const bodyStart = closeP + 1;
			const bodyEnd =
				tokens[bodyStart]?.text === "{" && matchClose[bodyStart]! >= 0
					? matchClose[bodyStart]! + 1
					: scanExpressionEnd(tokens, bodyStart, false) + 1;
			const firstTok = tokens[k + 2];
			if (firstTok?.kind === "id" && (firstTok.text === "let" || firstTok.text === "const")) {
				// Find top-level `of` / `in` inside header
				let ofOrInIdx = -1;
				let hdrDepth = 0;
				for (let j = k + 3; j < closeP; j++) {
					const ht = tokens[j]!;
					if (ht.kind === "punct") {
						if (ht.text === "(" || ht.text === "[" || ht.text === "{") hdrDepth++;
						else if (ht.text === ")" || ht.text === "]" || ht.text === "}") hdrDepth--;
						else if (ht.text === ";" && hdrDepth === 0) break;
					} else if (hdrDepth === 0 && ht.kind === "id" && (ht.text === "of" || ht.text === "in")) {
						ofOrInIdx = j;
						break;
					}
				}
				const forScope = makeScope(current, false);
				if (ofOrInIdx >= 0) {
					const bound: { name: string; line: number; idx: number }[] = [];
					parseBindingPattern(tokens, matchClose, k + 3, bound);
					for (const b of bound) {
						skippedForHeaders.add(b.idx);
						if (!forScope.decls.has(b.name)) {
							forScope.decls.set(b.name, {
								declTokenIdx: b.idx,
								declLine: b.line,
								initStartIdx: ofOrInIdx + 1,
								initEndIdx: closeP,
								kind: "var",
							});
						}
					}
				} else {
					let cur = k + 3;
					while (cur < closeP && tokens[cur]?.text !== ";") {
						const bound: { name: string; line: number; idx: number }[] = [];
						const afterPat = parseBindingPattern(tokens, matchClose, cur, bound);
						if (bound.length === 0) break;
						let initStart = afterPat;
						let initEnd = afterPat;
						if (tokens[afterPat]?.text === "=") {
							initStart = afterPat + 1;
							// Scan up to top-level `,` or `;` within `closeP`
							let d = 0;
							let j = initStart;
							while (j < closeP) {
								const ht = tokens[j]!;
								if (ht.kind === "punct") {
									if (ht.text === "(" || ht.text === "[" || ht.text === "{") d++;
									else if (ht.text === ")" || ht.text === "]" || ht.text === "}") d--;
									else if (d === 0 && (ht.text === "," || ht.text === ";")) break;
								}
								j++;
							}
							initEnd = j;
						}
						for (const b of bound) {
							skippedForHeaders.add(b.idx);
							if (!forScope.decls.has(b.name)) {
								forScope.decls.set(b.name, {
									declTokenIdx: b.idx,
									declLine: b.line,
									initStartIdx: initStart,
									initEndIdx: initEnd,
									kind: "var",
								});
							}
						}
						if (tokens[initEnd]?.text === ",") {
							cur = initEnd + 1;
							continue;
						}
						break;
					}
				}
				skipForBindingUntil = closeP;
				if (forScope.decls.size > 0) {
					allScopes.push(forScope);
					exprScopePops.push({ endIdx: bodyEnd, prevScope: current });
					current = forScope;
				}
			} else if (firstTok?.kind === "id" && firstTok.text === "var") {
				const fnScope = nearestFunctionScope(current);
				let cur = k + 3;
				while (cur < closeP && tokens[cur]?.text !== ";") {
					const bound: { name: string; line: number; idx: number }[] = [];
					const afterPat = parseBindingPattern(tokens, matchClose, cur, bound);
					if (bound.length === 0) break;
					for (const b of bound) {
						skippedForHeaders.add(b.idx);
						addShadow(fnScope, b.name);
					}
					const nextSep = skipDefaultInitializer(tokens, afterPat, closeP);
					if (tokens[nextSep]?.text === ",") {
						cur = nextSep + 1;
						continue;
					}
					break;
				}
				skipForBindingUntil = closeP;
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
					const openBraceIdx = p;
					const hasName = nextTok.kind === "id" && nextTok.text !== "extends" && !JS_KEYWORDS.has(nextTok.text);
					const className = hasName ? nextTok.text : null;
					if (className !== null && !isExpressionPrefix(k)) {
						// Class declaration has lexical TDZ until class evaluation completes (including `extends`!)
						if (!current.decls.has(className)) {
							current.decls.set(className, {
								declTokenIdx: k + 1,
								declLine: nextTok.line,
								initStartIdx: k + 2,
								initEndIdx: openBraceIdx,
								kind: "class",
							});
						}
					}
					// Do NOT skip `extends Base` — record `openBraceIdx` so `extends` expressions scan synchronously!
					classBodies.set(openBraceIdx, { className });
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
				pendingFnBlock = { deferred: false, params: shadows, isFunction: false };
			}
			k = closeP;
			continue;
		}

		// Handle `function [name](params) {`
		if (t.kind === "id" && t.text === "function") {
			let p = k + 1;
			if (tokens[p]?.text === "*") p++;
			const fnNameTok = tokens[p];
			const fnName = fnNameTok?.kind === "id" && !JS_KEYWORDS.has(fnNameTok.text) ? fnNameTok.text : null;
			if (fnName !== null) p++;
			if (tokens[p]?.text === "(" && matchClose[p]! >= 0) {
				const closeP = matchClose[p]!;
				const params = extractParamNames(tokens, matchClose, p, closeP);
				if (fnName !== null) {
					params.add(fnName);
					if (!isExpressionPrefix(k)) {
						addShadow(current, fnName);
					}
				}
				const isAsyncFn = tokens[k - 1]?.kind === "id" && tokens[k - 1]?.text === "async";
				const bodyOpen = closeP + 1;
				const bodyClose = tokens[bodyOpen]?.text === "{" ? (matchClose[bodyOpen] ?? -1) : -1;
				const isDirectIife = !isAsyncFn && bodyClose >= 0 && tokens[bodyClose + 1]?.text === "(";
				pendingFnBlock = {
					deferred: !isDirectIife && !isInsideSyncHofCall(),
					params,
					isFunction: true,
				};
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
				pendingFnBlock = { deferred: true, params, isFunction: true };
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
			parenStack.push({
				openIdx: k,
				syncHof: syncCallParens.has(k),
				braceDepth: braceStack.length,
				exprScopeDepth: exprScopePops.length,
			});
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
			const clsMeta = classBodies.get(k);
			if (clsMeta !== undefined) {
				// Class body runs `static` fields & blocks synchronously; methods & instance fields stay deferred.
				const next = makeScope(current, false, false);
				if (clsMeta.className !== null) addShadow(next, clsMeta.className);
				allScopes.push(next);
				braceStack.push({ isBlock: true, isClassBody: true, prevScope: current });
				current = next;
				pendingFnBlock = null;
			} else if (pendingFnBlock !== null) {
				const next = makeScope(current, pendingFnBlock.deferred, pendingFnBlock.isFunction);
				paramShadows.set(next, pendingFnBlock.params);
				allScopes.push(next);
				braceStack.push({ isBlock: true, isClassBody: false, prevScope: current });
				current = next;
				pendingFnBlock = null;
			} else if (isObjectLiteralOpen(k)) {
				braceStack.push({ isBlock: false, isClassBody: false, prevScope: current });
			} else {
				const next = makeScope(current, false, false);
				allScopes.push(next);
				braceStack.push({ isBlock: true, isClassBody: false, prevScope: current });
				current = next;
			}
			continue;
		}
		if (t.kind === "punct" && t.text === "}") {
			const popped = braceStack.pop();
			if (popped?.isBlock) current = popped.prevScope;
			continue;
		}

		// Handle `var` declaration: hoisted to nearest enclosing function scope so it properly shadows outer `const`/`let`
		if (t.kind === "id" && t.text === "var" && k > skipForBindingUntil) {
			const fnScope = nearestFunctionScope(current);
			let cur = k + 1;
			while (cur < tokens.length) {
				const bound: { name: string; line: number; idx: number }[] = [];
				const afterPat = parseBindingPattern(tokens, matchClose, cur, bound);
				if (bound.length === 0) break;
				for (const b of bound) {
					skippedForHeaders.add(b.idx);
					addShadow(fnScope, b.name);
				}
				let initEnd = afterPat;
				if (tokens[afterPat]?.text === "=") {
					initEnd = scanExpressionEnd(tokens, afterPat + 1);
				}
				if (tokens[initEnd]?.text === ",") {
					cur = initEnd + 1;
					continue;
				}
				break;
			}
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
							kind: "var",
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
			// Skip ONLY real object property keys (`{ key:` / `, key:`) and block statement labels (`; label:` / `{ label:`),
			// NEVER ternary branches inside object literals (`{ speed: fast ? FAST : 1 }`)!
			if (
				next?.kind === "punct" &&
				next.text === ":" &&
				(prev === undefined ||
					prev.text === "{" ||
					prev.text === "," ||
					(braceStack.at(-1)?.isBlock !== false && (prev.text === "}" || prev.text === ";")))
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
							const declKind = decl.kind === "class" ? "class" : "const/let";
							defects.push({
								kind: "tdz",
								line: ref.line,
								message: `Temporal Dead Zone bug: "${ref.name}" is used on line ${ref.line} before its ${declKind} declaration on line ${decl.declLine}. Move the declaration above line ${ref.line}.`,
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

/** Replaces JS comments and string/template text with spaces while preserving line numbers (handling all ECMAScript LineTerminators). */
function stripJsCommentsAndStringsPreserveLines(code: string): string {
	const out: string[] = [];
	let i = 0;
	const n = code.length;
	let atLineStart = true;
	while (i < n) {
		const ch = code[i]!;
		const chCode = code.charCodeAt(i);
		if (isJsLineTerminator(chCode)) {
			out.push("\n");
			atLineStart = true;
			i += chCode === 13 && code.charCodeAt(i + 1) === 10 ? 2 : 1;
			continue;
		}
		if (ch === " " || ch === "\t" || ch === "\v" || ch === "\f" || chCode === 0x00a0 || chCode === 0xfeff) {
			out.push(ch);
			i++;
			continue;
		}
		if (ch === "/" && code[i + 1] === "/") {
			out.push("  ");
			i += 2;
			while (i < n && !isJsLineTerminator(code.charCodeAt(i))) {
				out.push(" ");
				i++;
			}
			continue;
		}
		if (ch === "<" && code.startsWith("<!--", i)) {
			out.push("    ");
			i += 4;
			while (i < n && !isJsLineTerminator(code.charCodeAt(i))) {
				out.push(" ");
				i++;
			}
			continue;
		}
		if (atLineStart && ch === "-" && code.startsWith("-->", i)) {
			out.push("   ");
			i += 3;
			while (i < n && !isJsLineTerminator(code.charCodeAt(i))) {
				out.push(" ");
				i++;
			}
			continue;
		}
		if (ch === "/" && code[i + 1] === "*") {
			out.push("  ");
			i += 2;
			while (i < n && !(code[i] === "*" && code[i + 1] === "/")) {
				const bc = code.charCodeAt(i);
				if (isJsLineTerminator(bc)) {
					out.push("\n");
					atLineStart = true;
					i += bc === 13 && code.charCodeAt(i + 1) === 10 ? 2 : 1;
					continue;
				}
				out.push(" ");
				i++;
			}
			if (i < n) {
				out.push("  ");
				i += 2;
			}
			continue;
		}
		if (ch === "'" || ch === '"' || ch === "`") {
			const quote = ch;
			atLineStart = false;
			out.push(" ");
			i++;
			while (i < n && code[i] !== quote) {
				const sc = code.charCodeAt(i);
				if (sc === 92) {
					out.push(" ");
					if (i + 1 < n) {
						const nextCode = code.charCodeAt(i + 1);
						if (isJsLineTerminator(nextCode)) {
							out.push("\n");
							i += nextCode === 13 && code.charCodeAt(i + 2) === 10 ? 3 : 2;
							continue;
						}
						out.push(" ");
					}
					i += 2;
					continue;
				}
				if (quote !== "`" && (sc === 10 || sc === 13)) break;
				if (isJsLineTerminator(sc)) {
					out.push("\n");
					i += sc === 13 && code.charCodeAt(i + 1) === 10 ? 2 : 1;
					continue;
				}
				out.push(" ");
				i++;
			}
			if (i < n && code[i] === quote) {
				out.push(" ");
				i++;
			}
			continue;
		}
		atLineStart = false;
		out.push(ch);
		i++;
	}
	return out.join("");
}

/** Detects known sprite-sheet slicing and double-flip bugs (e.g. Ninja Adventure 16x28 or outer ctx.scale(-1,1) around GameKit.drawActor). */
function detectSpriteSlicingDefects(html: string, blocks: readonly InlineScriptBlock[]): readonly ScriptDefect[] {
	const defects: ScriptDefect[] = [];
	const hasNinjaSprite = /ninja-adventure\/content\/character\/[^"'`\s]+\/sprite\.png/i.test(html);
	for (const block of blocks) {
		const cleanCode = stripJsCommentsAndStringsPreserveLines(block.code);
		if (hasNinjaSprite) {
			const m = /\b(?:fh|frameH|frameHeight|cellH)\s*=\s*28\b/.exec(cleanCode);
			if (m) {
				const line = block.startLine + cleanCode.slice(0, m.index).split("\n").length - 1;
				defects.push({
					kind: "sprite-slicing",
					line,
					message: `Broken Ninja Adventure sprite-sheet slicing on line ${line}: sprite.png is 64x112 (4 direction columns x 7 rows of 16x16 frames), NOT 16x28. Use fw = 16, fh = 16 with col = direction (0..3) and row = walkFrame (0..3).`,
				});
			}
		}
		if (/GameKit\.drawActor\s*\(/.test(cleanCode)) {
			const lines = cleanCode.split("\n");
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
						const drawLine = block.startLine + i;
						const scaleLine = block.startLine + j;
						defects.push({
							kind: "sprite-slicing",
							line: drawLine,
							message: `Double horizontal flip near line ${drawLine}: GameKit.drawActor() already flips sprites via actor.facing / { facing }. Remove the outer ctx.scale(-1, 1) on line ${scaleLine} so left-facing characters do not moonwalk backwards.`,
						});
						break;
					}
					if (saves > 0) closedBlocks = Math.max(0, closedBlocks - saves);
				}
			}
		}
	}
	return defects;
}

/** Isomorphic (browser + server) static HTML5 game script defect detector (unclosed scripts, TDZ, sprite-slicing). */
export function detectHtmlScriptDefects(html: string): readonly ScriptDefect[] {
	const defects: ScriptDefect[] = [];
	const scanned = scanHtmlScripts(html);
	if (scanned.unclosedLine !== null) {
		defects.push({
			kind: "structure",
			line: scanned.unclosedLine,
			message: `Unclosed <script> tag starting near line ${scanned.unclosedLine}: HTML appears truncated before </script>.`,
		});
		return defects;
	}
	for (const { code, startLine, isModule } of scanned.blocks) {
		defects.push(...detectTdzDefects(code, startLine, isModule));
	}
	defects.push(...detectSpriteSlicingDefects(html, scanned.blocks));
	return defects;
}
