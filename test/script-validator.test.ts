// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Marsmensch <928334+Marsmensch@users.noreply.github.com>
// Comprehensive tests for the structural HTML5 game pre-flight validator (`script-validator.ts` + `server-validator.ts`):
// - Real V8 SyntaxError catching (truncated scripts, missing braces, invalid syntax)
// - Block-scoped TDZ catching (both direct same-block AND inside synchronous .forEach/.map/.filter callbacks)
// - Zero false positives on valid deferred callbacks (addEventListener, setTimeout, rAF, shadowed params, for-loops)
// - Broken sprite-sheet slicing detection (e.g. Ninja Adventure 64x112 16x16 sliced as 16x28)

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { analyzeGameHtml } from "../audit.ts";
import { defaultStudioSettings } from "../contract.ts";
import { detectHtmlScriptDefects, detectTdzDefects, extractInlineScripts } from "../script-validator.ts";
import { checkScriptsSyntaxV8, hasRealVisualAssets, validateGameHtmlOnServer } from "../server-validator.ts";

describe("script-validator.ts & server-validator.ts", () => {
	it("catches JS SyntaxError with V8 native parser before saving or editing", () => {
		const broken = `<!DOCTYPE html><html><body><script>
			function loop() {
				const x = 1;
				if (x > 0) {
					console.log(x);
			}
		</script></body></html>`;
		const errs = checkScriptsSyntaxV8(broken);
		assert.equal(errs.length, 1);
		assert.equal(errs[0]!.kind, "syntax");
		assert.ok(validateGameHtmlOnServer(broken)?.includes("SyntaxError"));
	});

	it("catches direct same-scope TDZ bugs before const/let declaration", () => {
		const code = `
			function render() {
				const pulse = Math.sin(timeSec * 5);
				const timeSec = performance.now() / 1000;
				return pulse + timeSec;
			}
		`;
		const defects = detectTdzDefects(code, 10);
		assert.equal(defects.length, 1);
		assert.equal(defects[0]!.kind, "tdz");
		assert.ok(defects[0]!.message.includes('"timeSec"'));
		assert.ok(defects[0]!.message.includes("line 12"));
		assert.ok(defects[0]!.message.includes("line 13"));
	});

	it("catches TDZ bugs inside synchronous .forEach/.map callbacks (the exact overnight-patch class of crash!)", () => {
		const html = `<!DOCTYPE html><html><body><canvas id="c"></canvas><script>
			function render(levelData) {
				levelData.potions.forEach(p => {
					const py = p.y + Math.sin(timeSec * 5) * 3;
					console.log(py);
				});
				const timeSec = performance.now() / 1000;
				levelData.ghosts.forEach(g => {
					const gy = g.y + Math.sin(timeSec * 4);
					console.log(gy);
				});
			}
			requestAnimationFrame(() => render({ potions: [], ghosts: [] }));
		</script></body></html>`;
		const defects = detectHtmlScriptDefects(html);
		assert.equal(defects.length, 1);
		assert.equal(defects[0]!.kind, "tdz");
		assert.ok(defects[0]!.message.includes('"timeSec"'));
		assert.ok(validateGameHtmlOnServer(html)?.includes("Temporal Dead Zone"));

		const audit = analyzeGameHtml(html, defaultStudioSettings());
		assert.ok(audit.findings.some((f) => f.includes("Temporal Dead Zone")));
		assert.ok(audit.score <= 75);
	});

	it("has ZERO false positives on valid deferred event listeners, rAF, class methods, inner-block shadowing & for-loops", () => {
		const validHtml = `<!DOCTYPE html><html><body><canvas id="c"></canvas><script>
			class SoundPool {
				play() {
					if (!audioAllowed) return;
					return projectiles.length;
				}
			}
			let audioAllowed = false;
			let projectiles = [];
			window.addEventListener("keydown", (e) => {
				if (e.key === "Space") jump();
				console.log(gameState);
			});
			requestAnimationFrame(() => loop(performance.now()));
			setTimeout(() => console.log(gameState), 100);
			let gameState = "menu";
			const jump = () => { gameState = "playing"; };
			function loop(now) {
				const timeSec = now / 1000;
				for (let i = 0; i < 4; i++) {
					const px = i * timeSec;
					if (px > 0) console.log(px);
				}
				const items = [1, 2, 3];
				items.forEach((timeSec) => {
					const pImg = timeSec;
					void pImg;
				});
				const px = 42;
				const pImg = 99;
				const obj = { timeSec: 1, label: "ok" };
				void obj.timeSec;
				void px;
				void pImg;
				requestAnimationFrame(loop);
			}
		</script></body></html>`;
		assert.deepEqual(checkScriptsSyntaxV8(validHtml), []);
		assert.deepEqual(detectHtmlScriptDefects(validHtml), []);
		assert.equal(validateGameHtmlOnServer(validHtml), null);
	});

	it("catches broken Ninja Adventure 16x28 sprite-sheet slicing and accepts proper 16x16 slicing", () => {
		const badSprite = `<!DOCTYPE html><html><body><script>
			const img = new Image();
			img.src = "/assets/packs/extra/ninja-adventure/content/character/samurai_blue/sprite.png";
			const fw = 16;
			const fh = 28;
			requestAnimationFrame(() => {});
		</script></body></html>`;
		const bad = detectHtmlScriptDefects(badSprite);
		assert.equal(bad.length, 1);
		assert.equal(bad[0]!.kind, "sprite-slicing");
		assert.ok(validateGameHtmlOnServer(badSprite)?.includes("16x16"));

		const goodSprite = badSprite.replace("const fh = 28;", "const fh = 16;");
		assert.deepEqual(detectHtmlScriptDefects(goodSprite), []);
		assert.equal(validateGameHtmlOnServer(goodSprite), null);
	});

	it("handles O(N) pathological input quickly, shadows arrow/for/catch/switch cleanly, and validates script MIME params", () => {
		// 1. O(N) DoS check: 200 KB of unclosed parens must finish cleanly in linear time
		const t0 = performance.now();
		detectTdzDefects("(".repeat(200_000));
		assert.ok(performance.now() - t0 < 1000, "detectTdzDefects took too long on pathological input");

		// 2. Parenthesized arrow params, for-let, catch(err), switch/case, postfix ++ / division, deferred ASI arrow
		const complexValid = `<!DOCTYPE html><html><body><canvas id="c"></canvas><script type="text/javascript; charset=utf-8">
			const fn = (player, enemy) => player + enemy;
			const player = 10;
			const enemy = 20;
			let count = 4;
			const half = count++ / 2;
			const arr = [1, 2, 3];
			arr.map((item, idx) => item + idx);
			const item = 99;
			for (let step = 0, stride = 2; step < 3; step++) { void step; void stride; }
			const step = 5;
			const stride = 8;
			try { throw new Error("ok"); } catch (err) { void err; }
			const err = "none";
			switch (player) {
				case 10: { const mode = "go"; void mode; break; }
			}
			const mode = "idle";
			void fn; void half; void item; void step; void stride; void err; void mode;
			requestAnimationFrame(() => {});
		</script ></body></html>`;
		assert.deepEqual(checkScriptsSyntaxV8(complexValid), []);
		assert.deepEqual(detectHtmlScriptDefects(complexValid), []);
		assert.equal(validateGameHtmlOnServer(complexValid), null);

		// 3. Rejects <script type="module"> cleanly instead of confusing SyntaxError
		const modHtml = `<!DOCTYPE html><html><body><script type="module">export const x = 1;</script></body></html>`;
		assert.ok(validateGameHtmlOnServer(modHtml)?.includes('type="module"'));

		// 4. Blocks short HTML sandbox escapes (no 1500-byte bypass)
		const shortTrap = `<!DOCTYPE html><html><body><meta http-equiv="refresh" content="0;url=https://evil.test"></body></html>`;
		assert.ok(validateGameHtmlOnServer(shortTrap)?.includes("refresh"));

		// 5. Handles nested deferred arrows inside sync HOFs, braceless for-loops, class fields, computed methods,
		//    object methods named `catch`, and regex literals after control-flow parens without false positives.
		const advancedValid = `<!doctype html><html><body><canvas id="c"></canvas><script>
			[1, 2].forEach(() => { window.onclick = () => HERO; });
			const HERO = { hp: 10 };
			for (let idx = 0; idx < 3; idx++) void idx;
			const idx = 99;
			class Enemy {
				hp = 10;
				[Symbol.toStringTag]() { return "Enemy"; }
				attack() { return HERO.hp; }
			}
			const api = { catch(err) { return err; }, async run() { return HERO; } };
			if (idx > 0) /a"b/.test("a");
			void Enemy; void api;
			requestAnimationFrame(() => {});
		</script></body></html>`;
		assert.deepEqual(detectHtmlScriptDefects(advancedValid), []);

		// 6. Catches TDZ in for-of iterable header referencing later const
		const forHeaderTdz = `<!doctype html><html><body><script>
			for (const e of ENEMIES) { void e; }
			const ENEMIES = [1, 2];
		</script></body></html>`;
		const forDefects = detectHtmlScriptDefects(forHeaderTdz);
		assert.ok(forDefects.some((d) => d.kind === "tdz" && d.message.includes("ENEMIES")));

		// 7. Rejects truncated HTML with an unclosed <script> tag and ignores commented-out <script>
		const truncatedHtml = `<!doctype html><html><body><canvas id="c"></canvas><script>const x = 1;`;
		assert.ok(validateGameHtmlOnServer(truncatedHtml)?.includes("Unclosed <script>"));
		const commentedScript = `<!doctype html><html><body><!-- <script>broken(</script> --><script>requestAnimationFrame(()=>{});</script></body></html>`;
		assert.equal(validateGameHtmlOnServer(commentedScript), null);

		// 8. Catches self-referential TDZ (`const x = x + 1`) while allowing deferred self-recursion (`const f = () => f()`)
		const selfTdz = `<!doctype html><html><body><script>const x = x + 1; void x;</script></body></html>`;
		assert.ok(detectHtmlScriptDefects(selfTdz).some((d) => d.kind === "tdz" && d.message.includes('"x"')));
		const deferredSelf = `<!doctype html><html><body><script>const f = () => f(); void f;</script></body></html>`;
		assert.deepEqual(detectHtmlScriptDefects(deferredSelf), []);

		// 9. O(N) on 540 KB `o.class;` and unclosed `<script ` payloads, plus `o.class` must not mask a following TDZ
		const t1 = performance.now();
		detectTdzDefects("o.class;\n".repeat(60_000));
		detectHtmlScriptDefects("<script ".repeat(50_000));
		assert.ok(performance.now() - t1 < 1000, "o.class and <script scans must stay linear O(N)");

		const oClassThenTdz = `<!doctype html><html><body><script>
			const o = { class: 1 };
			void o.class;
			{ const a = laterVal; const laterVal = 2; void a; }
		</script></body></html>`;
		assert.ok(
			detectHtmlScriptDefects(oClassThenTdz).some((d) => d.kind === "tdz" && d.message.includes('"laterVal"')),
			"o.class property access must not suppress TDZ in the following block",
		);

		// 10. HTML comment token inside JS string must NOT cause false-positive unclosed <script>
		const commentInString = `<!doctype html><html><body><script>const s = "<!-- not a comment"; void s; requestAnimationFrame(() => {});</script></body></html>`;
		assert.equal(validateGameHtmlOnServer(commentInString), null);
	});

	it("handles all 7 TDZ edge cases, data-src inline scripts, commented scale(-1,1), cross-script syntax, and SVG visuals", () => {
		// 1. ASI before unary/template tokens -> zero false positives; real TDZ across ASI still caught
		assert.deepEqual(detectTdzDefects("let timer = 0\n++timer\nvoid timer"), []);
		assert.deepEqual(detectTdzDefects("const p = { x: 0 }\nlet paused = false\n!paused && step(p)"), []);
		assert.deepEqual(detectTdzDefects("const a = 1\n`hello $" + "{a}`"), []);
		assert.equal(detectTdzDefects("let timer = 0\n++later\nconst later = 1").length, 1);

		// 2. Deferred arrow inside expression-body sync HOF -> zero false positives; direct sync use still caught
		assert.deepEqual(detectTdzDefects("buttons.map(b => () => { start(LEVELS[0]); });\nconst LEVELS = [];"), []);
		assert.deepEqual(detectTdzDefects("buttons.map(b => () => start(LEVELS[0]));\nconst LEVELS = [];"), []);
		assert.equal(detectTdzDefects("buttons.map(b => start(LEVELS[0]));\nconst LEVELS = [];").length, 1);

		// 3. `var` / `function` shadowing inside sync callbacks & blocks -> zero false positives
		assert.deepEqual(
			detectTdzDefects("items.forEach(() => { var bonus = 5; total += bonus; });\nconst bonus = 10;"),
			[],
		);
		assert.deepEqual(detectTdzDefects("items.forEach(() => { function f() {} f(); });\nconst f = 1;"), []);
		assert.equal(detectTdzDefects("items.forEach(() => { var x = LATER; void x; });\nconst LATER = 5;").length, 1);

		// 4. Computed `[KEY]:` & keyword/string destructuring keys
		assert.deepEqual(detectTdzDefects('const KEY = "hp";\nvoid KEY;\nconst { [KEY]: hp } = obj;\nvoid hp;'), []);
		assert.equal(detectTdzDefects('const { [LATER_KEY]: hp } = obj;\nconst LATER_KEY = "hp";\nvoid hp;').length, 1);
		assert.deepEqual(
			detectTdzDefects(
				'items.forEach(({ default: val, class: cls, "a-b": ab }) => { void val; void cls; void ab; });\nconst val = 1; const cls = 2; const ab = 3;',
			),
			[],
		);

		// 5. `class` TDZ + `extends` + `static` fields & blocks (instance fields & methods remain deferred)
		assert.equal(detectTdzDefects("const h = new Player();\nclass Player {}").length, 1);
		assert.equal(detectTdzDefects("class Sub extends Base {}\nconst Base = class {};").length, 1);
		assert.equal(detectTdzDefects("class Foo { static x = BAR; }\nconst BAR = 1;").length, 1);
		assert.equal(detectTdzDefects("class Foo { static { use(BAR); } }\nconst BAR = 1;").length, 1);
		assert.deepEqual(detectTdzDefects("class Foo { hp = BAR; static run() { return BAR; } }\nconst BAR = 1;"), []);

		// 6. Ternary inside object literal
		assert.equal(detectTdzDefects("const c = { speed: fast ? FAST : 1 };\nconst FAST = 10;").length, 1);

		// 7. `for (const x of x)` header scoping + sync IIFEs
		assert.equal(detectTdzDefects("const x = [1];\nfor (const x of x) { void x; }").length, 1);
		assert.equal(detectTdzDefects("for (let i = i; i < 3; i++) { void i; }").length, 1);
		assert.equal(detectTdzDefects("(() => use(W))();\nconst W = 800;").length, 1);

		// 8. `data-src=` must NOT skip inline script validation
		const dataSrcHtml = `<!doctype html><html><body><script data-src="x.js">const a = b; const b = 1;</script></body></html>`;
		assert.equal(extractInlineScripts(dataSrcHtml).length, 1);
		assert.ok(detectHtmlScriptDefects(dataSrcHtml).some((d) => d.kind === "tdz"));
		assert.equal(extractInlineScripts(`<script src="x.js">const a = b; const b = 1;</script>`).length, 0);

		// 9. Commented or string `.scale(-1, 1)` around `GameKit.drawActor` must NOT trigger double-flip
		const commentedScale = `<!doctype html><html><body><script>
			// Do not use ctx.scale(-1, 1) around drawActor
			const note = "ctx.scale(-1, 1)";
			GameKit.drawActor(ctx, hero, 100, 200, 96);
		</script></body></html>`;
		assert.deepEqual(detectHtmlScriptDefects(commentedScale), []);

		// 10. Combined classic-scripts V8 parse catches cross-script global `const`/`let`/`class` redeclaration
		const crossScriptDup = `<!doctype html><html><body><script>const HERO_HP = 5;</script><script>const HERO_HP = 10;</script></body></html>`;
		const crossErrs = checkScriptsSyntaxV8(crossScriptDup);
		assert.equal(crossErrs.length, 1);
		assert.equal(crossErrs[0]!.kind, "syntax");
		assert.ok(crossErrs[0]!.message.includes("Cross-script"));

		// 11. `hasRealVisualAssets` accepts `<svg>` / `data:image/svg+xml` when `!requireRasterAssets`
		const svgGame = `<!doctype html><html><body><svg viewBox="0 0 32 32"><circle cx="16" cy="16" r="12"/></svg></body></html>`;
		assert.equal(hasRealVisualAssets(svgGame, false), true);
		assert.equal(hasRealVisualAssets(svgGame, true), false);
		const dataSvgGame = `<img src="data:image/svg+xml,<svg></svg>">`;
		assert.equal(hasRealVisualAssets(dataSvgGame, false), true);
		assert.equal(hasRealVisualAssets(dataSvgGame, true), false);
	});

	it("shares canonical HTML5 parsing in scanHtmlScripts (SEC-01) and runs PERF_TRAPS on comment-stripped JS (SEC-10)", () => {
		// SEC-01: Attribute smuggling (`title=" src=1"`, `title=" type=text/plain"`) must NOT skip inline script validation
		const srcSmuggle = `<!doctype html><html><body><script title=" src=1">const a = b; const b = 1;</script></body></html>`;
		assert.equal(extractInlineScripts(srcSmuggle).length, 1);
		assert.ok(detectHtmlScriptDefects(srcSmuggle).some((d) => d.kind === "tdz"));
		assert.ok(validateGameHtmlOnServer(srcSmuggle)?.includes("Temporal Dead Zone"));

		const typeSmuggle = `<!doctype html><html><body><script title=" type=text/plain">function bad( {</script></body></html>`;
		assert.equal(extractInlineScripts(typeSmuggle).length, 1);
		assert.equal(checkScriptsSyntaxV8(typeSmuggle).length, 1);
		assert.ok(validateGameHtmlOnServer(typeSmuggle)?.includes("SyntaxError"));

		// SEC-01: Abrupt-closing HTML5 comments (`<!-->`, `<!--->`) and unquoted attrs with quotes (`data-x=a'b`)
		const abruptTdz = `<!doctype html><html><body><!--><script>const a = b; const b = 1;</script></body></html>`;
		assert.equal(extractInlineScripts(abruptTdz).length, 1);
		assert.ok(detectHtmlScriptDefects(abruptTdz).some((d) => d.kind === "tdz"));

		const abruptSyntax = `<!doctype html><html><body><!---><script>function bad( {</script></body></html>`;
		assert.equal(checkScriptsSyntaxV8(abruptSyntax).length, 1);

		const unquotedQuoteAttr = `<!doctype html><html><body><script data-x=a'b>const a = b; const b = 1;</script></body></html>`;
		assert.equal(extractInlineScripts(unquotedQuoteAttr).length, 1);
		assert.ok(detectHtmlScriptDefects(unquotedQuoteAttr).some((d) => d.kind === "tdz"));

		// SEC-01: Raw text elements (`<textarea>`, `<title>`, `<xmp>`) containing `<script>` must NOT false-positive
		const rawElems = `<!doctype html><html><head><title><script>broken(</script></title></head><body><textarea><script>broken(</script></textarea><xmp><script>broken(</script></xmp><script>requestAnimationFrame(()=>{});</script></body></html>`;
		assert.equal(extractInlineScripts(rawElems).length, 1);
		assert.deepEqual(checkScriptsSyntaxV8(rawElems), []);
		assert.equal(validateGameHtmlOnServer(rawElems), null);

		// SEC-10: PERF_TRAPS must ignore JS comments and non-script HTML prose while still catching real active traps
		const commentedPerf = `<!doctype html><html><body><p>Never use ctx.filter = "blur(4px)" or setInterval(fn, 10)</p><canvas id="c"></canvas><script>
			// avoid ctx.filter = "blur(4px)" and /* nested */
			/* also avoid setInterval(tick, 10) */
			${"// safe padding line\n".repeat(120)}
			function tick() { requestAnimationFrame(tick); }
			requestAnimationFrame(tick);
		</script></body></html>`;
		assert.ok(Buffer.byteLength(commentedPerf, "utf8") > 1500);
		assert.equal(validateGameHtmlOnServer(commentedPerf), null);

		const activePerfSmuggled = `<!doctype html><html><body><canvas id="c"></canvas><script title=" src=1">
			${"// padding\n".repeat(150)}
			function draw(ctx) { ctx.filter = "blur(4px)"; requestAnimationFrame(() => draw(ctx)); }
		</script></body></html>`;
		assert.ok(validateGameHtmlOnServer(activePerfSmuggled)?.includes("blur"));
	});

	it("handles H1 RAWTEXT <noembed>, H2 double-escaped <script>, and H3 \\r/\\u2028/\\u2029 line terminators", () => {
		// H1: <noembed> RAWTEXT closes before <script> even inside fake attribute quotes
		const noembedScript = `<!doctype html><html><body><noembed><a title="</noembed><script>const a = b; const b = 1;</script>">"></body></html>`;
		assert.equal(extractInlineScripts(noembedScript).length, 1);
		assert.ok(detectHtmlScriptDefects(noembedScript).some((d) => d.kind === "tdz"));
		assert.ok(validateGameHtmlOnServer(noembedScript)?.includes("Temporal Dead Zone"));

		// H2: HTML5 script data double-escaped state (`<!-- <script> // </script> ... --> </script>`)
		const doubleEscapedTdz = `<!doctype html><html><body><script>\n<!-- <script>\n// </script>\nconst a = b; const b = 1;\n-->\n</script></body></html>`;
		const blocks = extractInlineScripts(doubleEscapedTdz);
		assert.equal(blocks.length, 1);
		assert.ok(blocks[0]!.code.includes("const a = b;"));
		assert.ok(detectHtmlScriptDefects(doubleEscapedTdz).some((d) => d.kind === "tdz" && d.message.includes('"b"')));

		const doubleEscapedSyntax = `<!doctype html><html><body><script>\n<!-- <script>\n// </script>\nfunction broken( {\n-->\n</script></body></html>`;
		assert.equal(checkScriptsSyntaxV8(doubleEscapedSyntax).length, 1);

		// H3: ECMAScript LineTerminators (`\r`, `\u2028`, `\u2029`) terminate `//` comments in tokenizeJs & sprite-slicing
		for (const sep of ["\r", "\u2028", "\u2029"]) {
			const tdzCode = `// comment${sep}const a = b; const b = 1;`;
			assert.ok(
				detectTdzDefects(tdzCode).some((d) => d.kind === "tdz" && d.message.includes('"b"')),
				`tokenizeJs must terminate // on U+${sep.charCodeAt(0).toString(16)}`,
			);
			const spriteHtml = `<!doctype html><html><body><script>const s = "/assets/packs/extra/ninja-adventure/content/character/samurai_blue/sprite.png"; // c${sep}const fh = 28;</script></body></html>`;
			assert.ok(
				detectHtmlScriptDefects(spriteHtml).some((d) => d.kind === "sprite-slicing"),
				`stripJsCommentsAndStringsPreserveLines must terminate // on U+${sep.charCodeAt(0).toString(16)}`,
			);
		}
	});

	it("blocks H1 U+0130 index shifts, H2 hex script types, H3 SVG foreign scripts, and H4 expression-{} & member-access keywords", () => {
		// H1: U+0130 `İ` before `<script>` must NOT shift openTag slicing or skip V8/TDZ checks
		const dottedI = "\u0130";
		const dottedTdz = `${dottedI.repeat(8)}<script>/* src="x" > */ const a = b; const b = 1; </script>          `;
		assert.equal(extractInlineScripts(dottedTdz).length, 1);
		assert.ok(detectHtmlScriptDefects(dottedTdz).some((d) => d.kind === "tdz" && d.message.includes('"b"')));
		assert.ok(validateGameHtmlOnServer(dottedTdz)?.includes("Temporal Dead Zone"));

		// H2: Uppercase hex entity in `<script type="&#X74;ext/javascript">` is decoded and validated
		const hexTypeTdz = `<!doctype html><html><body><script type="&#X74;ext/&#x6A;avascript">const a = b; const b = 1;</script></body></html>`;
		assert.equal(extractInlineScripts(hexTypeTdz).length, 1);
		assert.ok(detectHtmlScriptDefects(hexTypeTdz).some((d) => d.kind === "tdz" && d.message.includes('"b"')));

		// H3: `<svg><title><script>`, `<svg><![CDATA[...]]><script>`, and `<svg><script src="x" /><script>`
		const svgTitleScript = `<!doctype html><html><body><svg><title><script>const a = b; const b = 1;</script></title></svg></body></html>`;
		assert.equal(extractInlineScripts(svgTitleScript).length, 1);
		assert.ok(detectHtmlScriptDefects(svgTitleScript).some((d) => d.kind === "tdz" && d.message.includes('"b"')));

		const svgCdataScript = `<!doctype html><html><body><svg><![CDATA[ ><a title=" ]]><script>const a = b; const b = 1;</script> "></svg></body></html>`;
		assert.equal(extractInlineScripts(svgCdataScript).length, 1);
		assert.ok(detectHtmlScriptDefects(svgCdataScript).some((d) => d.kind === "tdz" && d.message.includes('"b"')));

		const svgSelfCloseScript = `<!doctype html><html><body><svg><script src="x" /><script>const a = b; const b = 1;</script></svg></body></html>`;
		assert.equal(extractInlineScripts(svgSelfCloseScript).length, 1);
		assert.ok(detectHtmlScriptDefects(svgSelfCloseScript).some((d) => d.kind === "tdz" && d.message.includes('"b"')));

		// H4: Expression `{}` and member-access keywords (`.return`, `.if(...)`, `.in`) must NOT misclassify `/` as regex
		assert.ok(
			detectTdzDefects("const x = {} / (lateVar) / 1; const lateVar = 1;").some(
				(d) => d.kind === "tdz" && d.message.includes('"lateVar"'),
			),
			"Expression `{}` followed by `/` is division, not regex",
		);
		assert.ok(
			detectTdzDefects("const o = { return: 1 }; o.return / (lateVar) / 1; const lateVar = 1;").some(
				(d) => d.kind === "tdz" && d.message.includes('"lateVar"'),
			),
			"Member access `o.return / ...` is division, not regex",
		);
		assert.ok(
			detectTdzDefects("const o = { if: () => 1 }; o.if(1) / (lateVar) / 1; const lateVar = 1;").some(
				(d) => d.kind === "tdz" && d.message.includes('"lateVar"'),
			),
			"Member access `o.if(1) / ...` is division, not regex",
		);
		assert.ok(
			detectTdzDefects("const o = { in: 1 };\no.in\n{} /[/*]/; const a = lateVar; const lateVar = 1; // */").some(
				(d) => d.kind === "tdz" && d.message.includes('"lateVar"'),
			),
			"Member access `o.in` before block `{}` must allow regex `/[/*]/` without entering fake block comment",
		);
	});

	it("blocks H1 foreign SVG <script> extraction bypasses and H2 Unicode/of/await/class-extends TDZ lexer bypasses", () => {
		// H1: Foreign `<svg><script>` attribute `</script>`, ancestor `</svg>` breakout, and HTML5 Data-state assembly
		const svgAttrClose = `<!doctype html><html><body><svg><script>/*<g a="*/</script>" />*/const a = b; const b = 1;</script></svg></body></html>`;
		assert.ok(detectHtmlScriptDefects(svgAttrClose).some((d) => d.kind === "tdz" && d.message.includes('"b"')));

		const svgBreakout = `<!doctype html><html><body><svg><script>/*</svg><script>const a = b; const b = 1;</script>*/</script></body></html>`;
		assert.ok(detectHtmlScriptDefects(svgBreakout).some((d) => d.kind === "tdz" && d.message.includes('"b"')));

		const svgEntity = `<!doctype html><html><body><svg><script>/*&#x2a;/ const a = b; const b = 1; //*/</script></svg></body></html>`;
		assert.ok(detectHtmlScriptDefects(svgEntity).some((d) => d.kind === "tdz" && d.message.includes('"b"')));

		const svgComment = `<!doctype html><html><body><svg><script><!--\n/*\n-->const a = b; const b = 1;//*/</script></svg></body></html>`;
		assert.ok(detectHtmlScriptDefects(svgComment).some((d) => d.kind === "tdz" && d.message.includes('"b"')));

		const svgChildElem = `<!doctype html><html><body><svg><script>/* *<g/>/ const a = b; const b = 1; // */</script></svg></body></html>`;
		assert.ok(detectHtmlScriptDefects(svgChildElem).some((d) => d.kind === "tdz" && d.message.includes('"b"')));

		const svgCdata = `<!doctype html><html><body><svg><script>/* *<![CDATA[/ const a = b; const b = 1; // ]]> */</script></svg></body></html>`;
		assert.ok(detectHtmlScriptDefects(svgCdata).some((d) => d.kind === "tdz" && d.message.includes('"b"')));

		// H2a: Non-ASCII Unicode identifiers and `\u{...}` / `\uXXXX` escapes
		assert.ok(
			detectTdzDefects("const ä = 1; ä / (lateVar) / 1; const lateVar = 1;").some(
				(d) => d.kind === "tdz" && d.message.includes('"lateVar"'),
			),
			"Non-ASCII identifier `ä` followed by `/` is division, not regex",
		);
		assert.ok(
			detectTdzDefects("const a = 1; \\u{61} / (lateVar) / 1; const lateVar = 1;").some(
				(d) => d.kind === "tdz" && d.message.includes('"lateVar"'),
			),
			"Unicode escape identifier `\\u{61}` followed by `/` is division, not regex",
		);

		// H2b: Contextual keyword `of` outside `for (...)`
		assert.ok(
			detectTdzDefects("const of = 1;\nof\n{} /[/*]/; const x = lateVar; const lateVar = 1; // */").some(
				(d) => d.kind === "tdz" && d.message.includes('"lateVar"'),
			),
			"Contextual `of` outside `for (...)` must not treat `{}` as expression",
		);
		assert.ok(
			detectTdzDefects("const of = 1; of / (lateVar) / 1; const lateVar = 1;").some(
				(d) => d.kind === "tdz" && d.message.includes('"lateVar"'),
			),
			"Contextual `of` outside `for (...)` followed by `/` is division, not regex",
		);

		// H2c: Classic-script `await` vs async-function `await`
		assert.ok(
			detectTdzDefects("const await = 1; await / (lateVar) / 1; const lateVar = 1;").some(
				(d) => d.kind === "tdz" && d.message.includes('"lateVar"'),
			),
			"Classic top-level `await` followed by `/` is division, not regex",
		);
		assert.ok(
			detectTdzDefects(
				'async function f(x) { await /"[/*]/.test(x); } const a = lateVar; const lateVar = 1; // */',
			).some((d) => d.kind === "tdz" && d.message.includes('"lateVar"')),
			"Async function `await /re/` remains a valid regex literal without desyncing subsequent code",
		);

		// H2d: Inner `}` inside `class extends (...)` must not clear `classBraceStack`
		assert.ok(
			detectTdzDefects(
				"const C = class extends (function(){ return Object; })() {} / (lateVar) / 1; const lateVar = 1;",
			).some((d) => d.kind === "tdz" && d.message.includes('"lateVar"')),
			"Class expression with inner `}` inside `extends (...)` must treat class body `{}` as expression",
		);
		assert.ok(
			detectTdzDefects("const C = class extends (class {}) {} / (lateVar) / 1; const lateVar = 1;").some(
				(d) => d.kind === "tdz" && d.message.includes('"lateVar"'),
			),
			"Nested class expression inside `extends (...)` must preserve outer class expression state",
		);
	});

	it("blocks #91 H1 foreign IP/scope-barrier bypasses and all H2 JS lexer TDZ bypasses", () => {
		// H1 Repro 1a & 1b: TDZ inside HTML scripts revealed after IP end-tag unwind and scope-barrier preservation
		const repro1a = `<!doctype html><html><body><svg><desc></svg><![CDATA[><script>const a = b; const b = 1;</script>]]></body></html>`;
		assert.ok(detectHtmlScriptDefects(repro1a).some((d) => d.kind === "tdz" && d.message.includes('"b"')));

		const repro1b = `<!doctype html><html><body><div><table><tr><td><svg><g></div><title><script>const a = b; const b = 1;</script></title></svg></td></tr></table></div></body></html>`;
		assert.ok(detectHtmlScriptDefects(repro1b).some((d) => d.kind === "tdz" && d.message.includes('"b"')));

		// H2 Repros in tokenizeJs -> detectTdzDefects
		const tdzCases: readonly { readonly label: string; readonly code: string }[] = [
			{
				label: "spread typeof regex",
				code: `const a = [...typeof /[/*]/]; const x = lateVar; const lateVar = 1; // */`,
			},
			{
				label: "spread function expression division",
				code: `const o = { ...function() {} / (lateVar) / 1 }; const lateVar = 1;`,
			},
			{
				label: "arrow expression function division",
				code: `[1].map(() => function() {} / (lateVar) / 1); const lateVar = 1;`,
			},
			{
				label: "arrow expression class division",
				code: `[1].map(() => class {} / (lateVar) / 1); const lateVar = 1;`,
			},
			{
				label: "for-of destructuring default inside bracket",
				code: `for (let [a = 1] of /[/*]/.exec("*") ?? []) { const x = lateVar; const lateVar = 1; } // */`,
			},
			{
				label: "async string method await regex",
				code: `const o = { async "m"() { await /[/*]/.exec("*"); } }; const x = lateVar; const lateVar = 1; // */`,
			},
			{
				label: "async numeric method await regex",
				code: `const o = { async 0() { await /[/*]/.exec("*"); } }; const x = lateVar; const lateVar = 1; // */`,
			},
			{
				label: "async private method await regex",
				code: `class C { async #m() { await /[/*]/.exec("*"); } } const x = lateVar; const lateVar = 1; // */`,
			},
			{
				label: "async escaped method await regex",
				code: `const o = { async \\u006d() { await /[/*]/.exec("*"); } }; const x = lateVar; const lateVar = 1; // */`,
			},
			{
				label: "async escaped single-param arrow await regex",
				code: `const f = async \\u0078 => await /[/*]/.exec("*"); const x = lateVar; const lateVar = 1; // */`,
			},
			{
				label: "async outer class generator computed key await regex",
				code: `async function outer() { class C { *[await /[/*]/.exec("*")]() {} } } const x = lateVar; const lateVar = 1; // */`,
			},
			{
				label: "ternary colon exits async expression arrow",
				code: `const await = 1; const f = true ? async () => 1 : await / (lateVar) / 1; const lateVar = 1;`,
			},
			{
				label: "sync string method inside outer async resets inAsync",
				code: `const await = 1; async function outer() { const o = { "m"() { const x = await / (lateVar) / 1; const lateVar = 1; } }; }`,
			},
			{
				label: "sync numeric method inside outer async resets inAsync",
				code: `const await = 1; async function outer() { const o = { 0() { const x = await / (lateVar) / 1; const lateVar = 1; } }; }`,
			},
			{
				label: "sync escaped method inside outer async resets inAsync",
				code: `const await = 1; async function outer() { const o = { \\u006d() { const x = await / (lateVar) / 1; const lateVar = 1; } }; }`,
			},
			{
				label: "sync private method inside outer async resets inAsync",
				code: `const await = 1; async function outer() { class C { #m() { const x = await / (lateVar) / 1; const lateVar = 1; } } }`,
			},
			{
				label: "async arrow containing ternary preserves inAsync after inner colon",
				code: `const f = async (c) => c ? 1 : await /[/*]/.exec("*"); const x = lateVar; const lateVar = 1; // */`,
			},
		];

		for (const { label, code } of tdzCases) {
			assert.ok(
				detectTdzDefects(code).some((d) => d.kind === "tdz" && d.message.includes('"lateVar"')),
				`detectTdzDefects must catch TDZ for: ${label}`,
			);
		}
	});

	it("blocks #97 H1 foreign/list/implicit-close/head TDZ bypasses and all H2 (2a-2g) JS lexer TDZ bypasses", () => {
		// H1 1a/1b/1c/1d: TDZ inside `<title><script>` remains visible when unmatched HTML end tags are blocked
		for (const [label, html] of [
			[
				"1a svg:desc barrier",
				`<!doctype html><html><body><div><svg><desc><svg><g></div><title><script>const a = b; const b = 1;</script></title></svg></desc></svg></div></body></html>`,
			],
			[
				"1a math:annotation-xml barrier",
				`<!doctype html><html><body><div><math><annotation-xml><svg><g></div><title><script>const a = b; const b = 1;</script></title></svg></annotation-xml></math></div></body></html>`,
			],
			[
				"1b ul list-item barrier",
				`<!doctype html><html><body><li><ul><svg><g></li><title><script>const a = b; const b = 1;</script></title></svg></ul></li></body></html>`,
			],
			[
				"1c implicit dd/dt close",
				`<!doctype html><html><body><dd><dt><svg><g></dd><title><script>const a = b; const b = 1;</script></title></svg></dt></body></html>`,
			],
			[
				"1d ignored head inside foreignObject",
				`<!doctype html><html><body><svg><foreignObject><head><svg><g></head><title><script>const a = b; const b = 1;</script></title></svg></foreignObject></svg></body></html>`,
			],
		] as const) {
			assert.ok(
				detectHtmlScriptDefects(html).some((d) => d.kind === "tdz" && d.message.includes('"b"')),
				`detectHtmlScriptDefects must catch TDZ for ${label}`,
			);
		}

		// H2 2a-2g in tokenizeJs -> detectTdzDefects
		const h2TdzCases: readonly { readonly label: string; readonly code: string }[] = [
			{
				label: "2a bracketDepth on exprArrowStack (async outer)",
				code: `async function f() { const x = [() => 1] + await /[/*]/.exec("*"); const a = lateVar; const lateVar = 1; } // */`,
			},
			{
				label: "2a bracketDepth on exprArrowStack (reverse sync outer)",
				code: `const await = 1; const x = [async () => 1] + await / (lateVar) / 1; const lateVar = 1;`,
			},
			{
				label: "2b for (let async of ...)",
				code: `for (let async of /[/*]/.exec("*") ?? []) { const x = lateVar; const lateVar = 1; } // */`,
			},
			{
				label: "2b for (const async of ...)",
				code: `for (const async of /[/*]/.exec("*") ?? []) { const x = lateVar; const lateVar = 1; } // */`,
			},
			{
				label: "2b for (var async of ...)",
				code: `for (var async of /[/*]/.exec("*") ?? []) { const x = lateVar; const lateVar = 1; } // */`,
			},
			{
				label: "2c newline + binary plus inside async expr arrow",
				code: `const g = async () => 1\n+ await /[/*]/.exec("*"); const a = lateVar; const lateVar = 1; // */`,
			},
			{
				label: "2c newline + binary minus inside async expr arrow",
				code: `const g = async () => 1\n- await /[/*]/.exec("*"); const a = lateVar; const lateVar = 1; // */`,
			},
			{
				label: "2d ES2020 ternary ?.1 function division",
				code: `const f = false ?.1 : function() {} / (lateVar) / 1; const lateVar = 1;`,
			},
			{
				label: "2d ES2020 ternary ?.1 class division",
				code: `const f = false ?.1 : class {} / (lateVar) / 1; const lateVar = 1;`,
			},
			{
				label: "2e object class property name before async method",
				code: `const o = { class: 1, async m() { await /[/*]/.exec("*"); const a = lateVar; const lateVar = 1; } }; // */`,
			},
			{
				label: "2e class field named class before async method",
				code: `class C { class = 1\n async m() { await /[/*]/.exec("*"); const a = lateVar; const lateVar = 1; } } // */`,
			},
			{
				label: "2e class extends call inside object literal stays expression",
				code: `const o = { x: class extends foo() {} / (lateVar) / 1 }; const lateVar = 1;`,
			},
			{
				label: "2f async generator method with newline after star",
				code: `const o = { async *\nm() { await /[/*]/.exec("*"); const a = lateVar; const lateVar = 1; } }; // */`,
			},
			{
				label: "2f async generator private method with newline after star",
				code: `class C { async *\n#m() { await /[/*]/.exec("*"); const a = lateVar; const lateVar = 1; } } // */`,
			},
			{
				label: "2g spread before regex literal",
				code: `const a = [.../[/*]/.source]; const x = lateVar; const lateVar = 1; // */`,
			},
		];

		for (const { label, code } of h2TdzCases) {
			assert.ok(
				detectTdzDefects(code).some((d) => d.kind === "tdz" && d.message.includes('"lateVar"')),
				`detectTdzDefects must catch TDZ for: ${label}`,
			);
		}
	});
});
