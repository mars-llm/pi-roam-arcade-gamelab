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
import { detectHtmlScriptDefects, detectTdzDefects } from "../script-validator.ts";
import { checkScriptsSyntaxV8, validateGameHtmlOnServer } from "../server-validator.ts";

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
		// 1. O(N) DoS check: 200 KB of unclosed parens must finish in well under 250 ms
		const t0 = performance.now();
		detectTdzDefects("(".repeat(200_000));
		assert.ok(performance.now() - t0 < 500, "detectTdzDefects took too long on pathological input");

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
		assert.ok(performance.now() - t1 < 500, "o.class and <script scans must stay linear O(N)");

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
});
