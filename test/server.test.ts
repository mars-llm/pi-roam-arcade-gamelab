// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Marsmensch <928334+Marsmensch@users.noreply.github.com>
// Server integration tests for `arcade.gamelab`:
// - Auto-seeded Studio in Pi (zero manual setup) + persistent SQLite storage across reload
// - Role-based ticks across all 4 rungs (Viewer / Participant / Editor / Admin) on StudioKind & RobotKind
// - Dynamic N-lab support: create multiple labs, atomic daily quota enforcement, duplicate-title protection, +1 bonus
// - Surprise Me! + Overnight Auto-Improve Keep/Revert preference learning
// - Built-in zero-sidecar WASM Pixel Forge with SQLite LRU cache
// - Auto-merged child name privacy scanning on auditHtml & prepareExport

import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT as context, until, Workspace, withTicks } from "@earendil-works/pi-roam/v1";
import { OneThing } from "@earendil-works/pi-roam/v1/server";
import { type KindServer, kindServer, within } from "@earendil-works/pi-roam/v1/testing";
import { type GameId, type RobotId, RobotKind, SpeechKind, type StudioId, StudioKind } from "../contract.ts";
import { arcadePlugin } from "../plugin.ts";
import { overnightWindowKey } from "../server/automation.ts";
import arcadeServer from "../server.ts";
import { ArcadeStore } from "../store.ts";

const ROOT = fileURLToPath(new URL("../", import.meta.url));

const VALID_GAME_HTML = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Cosmic Bounce</title></head>
<body>
<canvas id="c"></canvas>
<script>
function loop() { requestAnimationFrame(loop); }
requestAnimationFrame(loop);
</script>
</body>
</html>`;

let k: KindServer<typeof StudioKind>;

beforeEach(async () => {
	k = await kindServer({ name: arcadePlugin.name, root: ROOT, server: arcadeServer }, StudioKind, context);
});
afterEach(() => k.close());

async function seededStudio(): Promise<StudioId> {
	return k.host.root(async (ctx) => {
		const seeded = await ctx.get(OneThing, { kind: StudioKind.name });
		await until(seeded.thing, (id) => id !== "", within("seeded arcade studio", ctx));
		return seeded.thing.value as StudioId;
	}, context);
}

async function createRobot(
	child: string,
	robot: string,
	age: number,
	theme: "cyber" | "celestial" | "forest" = "cyber",
	workspace = k.pi,
): Promise<RobotId> {
	return k.host.root(async (ctx) => {
		const ws = await ctx.get(Workspace, { workspace });
		const made = await ws.makeThing!(
			{
				kind: RobotKind.name,
				name: robot,
				input: {
					robot,
					child,
					age,
					language: "en",
					spokenRobotName: "",
					theme,
					voice: null,
					listenPauseSec: 1.4,
					dailyNewGamesLimit: null,
					sources: [],
					model: null,
				},
			},
			ctx,
		);
		return made.thing as RobotId;
	}, context);
}

describe("StudioKind role-based permissions (Viewer / Participant / Editor / Admin)", () => {
	it("enforces exact capabilities on every role rung", async () => {
		const studio = await seededStudio();
		const viewerUser = await k.person("Viewer");
		const kid = await k.person("Kid");
		const parent = await k.person("Parent");
		const adminUser = await k.person("Admin");

		await k.role(k.pi, studio, { kind: "person", person: viewerUser.person }, "viewer");
		await k.role(k.pi, studio, { kind: "person", person: kid.person }, "participant");
		await k.role(k.pi, studio, { kind: "person", person: parent.person }, "editor");
		await k.role(k.pi, studio, { kind: "person", person: adminUser.person }, "admin");

		// Viewer: read-only
		await k.holding(viewerUser, k.pi, studio, async (ref, ctx) => {
			assert.ok(ref.auditHtml !== undefined);
			assert.ok(ref.prepareExport !== undefined);
			assert.equal(ref.triggerSurprise, undefined);
			assert.equal(ref.setAutoImprove, undefined);
			assert.equal(ref.grantBonusGames, undefined);
			assert.equal(ref.updateSettings, undefined);
			const res = await ref.auditHtml!({ html: VALID_GAME_HTML }, ctx);
			assert.equal(res.passed, true);
		});

		// Participant: Surprise, Auto-Improve, Decide Upgrade, Forge Sprite, Ideas — NOT Configure or Manage
		await k.holding(kid, k.pi, studio, async (ref) => {
			assert.ok(ref.triggerSurprise !== undefined);
			assert.ok(ref.setAutoImprove !== undefined);
			assert.ok(ref.decideUpgrade !== undefined);
			assert.ok(ref.forgeSprite !== undefined);
			assert.ok(ref.addIdea !== undefined);
			assert.equal(ref.grantBonusGames, undefined);
			assert.equal(ref.runOvernightNow, undefined);
			assert.equal(ref.updateSettings, undefined);
			assert.equal(ref.removeIdea, undefined);
		});

		// Editor: bonus slots & overnight trigger — NOT admin settings
		await k.holding(parent, k.pi, studio, async (ref) => {
			assert.ok(ref.grantBonusGames !== undefined);
			assert.ok(ref.runOvernightNow !== undefined);
			assert.equal(ref.updateSettings, undefined);
			assert.equal(ref.removeIdea, undefined);
		});

		// Admin: full Studio settings & idea deletion
		await k.holding(adminUser, k.pi, studio, async (ref, ctx) => {
			assert.ok(ref.updateSettings !== undefined);
			assert.ok(ref.removeIdea !== undefined);
			const updated = await ref.updateSettings!({ defaultDailyNewGamesLimit: 2, maxHtmlKb: 180 }, ctx);
			assert.equal(updated.defaultDailyNewGamesLimit, 2);
			assert.equal(updated.maxHtmlKb, 180);
		});
	});
});

describe("N-Lab dynamic quotas, atomic saveGame guard, Auto-Improve & Surprise Me!", () => {
	it("enforces daily quotas independently per lab, blocks duplicate titles, and supports +1 bonus", async () => {
		const studio = await seededStudio();
		const r1 = await createRobot("Ada", "Byte", 8, "cyber");
		const r2 = await createRobot("Milo", "Nova", 11, "celestial");

		const adminUser = await k.person("Admin");
		await k.role(k.pi, studio, { kind: "person", person: adminUser.person }, "admin");
		await k.role(k.pi, r1, { kind: "person", person: adminUser.person }, "admin");
		await k.role(k.pi, r2, { kind: "person", person: adminUser.person }, "admin");

		// Set Studio default limit = 1 new game/day
		await k.holding(adminUser, k.pi, studio, async (ref, ctx) => {
			await ref.updateSettings!({ defaultDailyNewGamesLimit: 1 }, ctx);
		});

		// Lab 1 builds 1 game -> succeeds; editing existing game -> succeeds; 2nd new game -> refused!
		let game1Id!: GameId;
		await k.host.root(async (ctx) => {
			const ref = await ctx.get(RobotKind.contract, { workspace: k.pi, thing: r1 });
			const build = withTicks(ref, "build")!;
			const g1 = await build.saveGame({ title: "Star Bounce", emoji: "⭐", html: VALID_GAME_HTML }, ctx);
			game1Id = g1.game;

			// Updating existing game does NOT consume daily quota
			await build.saveGame(
				{ game: game1Id, title: "Star Bounce", emoji: "⭐", html: `${VALID_GAME_HTML}\n<!-- v2 -->` },
				ctx,
			);

			// 2nd brand-new game hits quota limit
			await assert.rejects(
				build.saveGame({ title: "Meteor Dash", emoji: "☄️", html: VALID_GAME_HTML }, ctx),
				/daily|limit/i,
			);
		}, context);

		// Lab 2 has its own independent 1/1 quota!
		await k.host.root(async (ctx) => {
			const ref = await ctx.get(RobotKind.contract, { workspace: k.pi, thing: r2 });
			const build = withTicks(ref, "build")!;
			const g2 = await build.saveGame({ title: "Star Bounce", emoji: "🌟", html: VALID_GAME_HTML }, ctx);
			assert.ok(g2.game);
		}, context);

		// Grant +1 bonus to Lab 1 -> duplicate title blocked, fresh title succeeds!
		await k.holding(adminUser, k.pi, studio, async (ref, ctx) => {
			const q = await ref.grantBonusGames!({ robot: r1, delta: 1 }, ctx);
			assert.equal(q.remaining, 1);
			assert.equal(q.bonus, 1);
		});

		await k.host.root(async (ctx) => {
			const ref = await ctx.get(RobotKind.contract, { workspace: k.pi, thing: r1 });
			const build = withTicks(ref, "build")!;
			// Same title rejected as duplicate
			await assert.rejects(
				build.saveGame({ title: "star bounce", emoji: "⭐", html: VALID_GAME_HTML }, ctx),
				/already exists/i,
			);
			// New title succeeds using the bonus slot
			const g3 = await build.saveGame({ title: "Meteor Dash", emoji: "☄️", html: VALID_GAME_HTML }, ctx);
			assert.ok(g3.game);
		}, context);
	});

	it("learns tastes from Keep/Revert upgrades, generates Surprise Me! briefs, and persists across reload", async () => {
		const studio = await seededStudio();
		const r1 = await createRobot("Ada", "Byte", 9, "forest");
		const adminUser = await k.person("Admin");
		await k.role(k.pi, studio, { kind: "person", person: adminUser.person }, "admin");
		await k.role(k.pi, r1, { kind: "person", person: adminUser.person }, "admin");

		let gameId!: GameId;
		await k.host.root(async (ctx) => {
			const ref = await ctx.get(RobotKind.contract, { workspace: k.pi, thing: r1 });
			const build = withTicks(ref, "build")!;
			const saved = await build.saveGame({ title: "Jungle Leap", emoji: "🐸", html: VALID_GAME_HTML }, ctx);
			gameId = saved.game;
		}, context);

		await k.holding(adminUser, k.pi, studio, async (ref, ctx) => {
			// Arm Auto-Improve
			const armed = await ref.setAutoImprove!({ robot: r1, game: gameId, enabled: true, tags: ["platformer"] }, ctx);
			assert.equal(armed.autoImprove, true);

			// Propose & Keep upgrade -> boosts tag affinity
			const u1 = await ref.proposeUpgrade!(
				{
					robot: r1,
					game: gameId,
					gameTitle: "Jungle Leap",
					featureTitle: "Double Jump Boots",
					featureSummary: "Adds sparkly mid-air double jump!",
					featureTags: ["double-jump"],
				},
				ctx,
			);
			const kept = await ref.decideUpgrade!({ robot: r1, upgrade: u1.upgrade, keep: true }, ctx);
			assert.equal(kept.status, "kept");
			// Idempotent second call must not double-bump affinity
			const keptAgain = await ref.decideUpgrade!({ robot: r1, upgrade: u1.upgrade, keep: true }, ctx);
			assert.equal(keptAgain.status, "kept");

			// Propose & Revert upgrade -> lowers tag affinity
			const u2 = await ref.proposeUpgrade!(
				{
					robot: r1,
					game: gameId,
					gameTitle: "Jungle Leap",
					featureTitle: "Countdown Clock",
					featureSummary: "Adds 15s timer.",
					featureTags: ["strict-timer"],
				},
				ctx,
			);
			const reverted = await ref.decideUpgrade!({ robot: r1, upgrade: u2.upgrade, keep: false }, ctx);
			assert.equal(reverted.status, "reverted");

			// Surprise Me! incorporates learned likes & dislikes and avoids Jungle Leap
			const surprise = await ref.triggerSurprise!({ robot: r1, twist: "glowing frogs" }, ctx);
			assert.ok(surprise.brief.includes("double-jump"));
			assert.ok(surprise.brief.includes("strict-timer"));
			assert.ok(surprise.brief.includes("Jungle Leap"));
			assert.ok(surprise.brief.includes("glowing frogs"));

			// Built-in WASM Pixel Forge caches into SQLite
			const f1 = await ref.forgeSprite!({ kind: "autotile", size: 16, material: "moss", seed: 99 }, ctx);
			assert.equal(f1.cached, false);
			const f2 = await ref.forgeSprite!({ kind: "autotile", size: 16, material: "moss", seed: 99 }, ctx);
			assert.equal(f2.cached, true);
			assert.equal(f2.hash, f1.hash);

			// Privacy export automatically blocks configured child name ("Ada") even with empty custom blocklist!
			const blocked = await ref.prepareExport!(
				{ slug: "jungle-leap", html: VALID_GAME_HTML.replace("Cosmic Bounce", "Ada's Cosmic Bounce") },
				ctx,
			);
			assert.equal(blocked.ok, false);
			assert.ok(blocked.privacyLeaks.some((l) => l.includes("Ada")));
		});

		// Reload server to verify SQLite persistence
		await k.reload();

		await k.holding(adminUser, k.pi, studio, async (ref, ctx) => {
			const snap = await ref.snapshot!({}, ctx);
			const doubleJump = snap.preferences.find((p) => p.tag === "double-jump");
			assert.equal(doubleJump?.affinity, 2);
			assert.equal(doubleJump?.keeps, 1);
			assert.ok(snap.preferences.some((p) => p.tag === "strict-timer" && p.affinity < 0));
			assert.ok(snap.surprises.some((s) => s.twist === "glowing frogs"));
		});
	});

	it("blocks broken syntax/TDZ on saveGame & editGame and blocks proposeUpgrade when runtime errors exist", async () => {
		const studio = await seededStudio();
		const r1 = await createRobot("Ada", "Byte", 8, "cyber");
		const adminUser = await k.person("Admin");
		await k.role(k.pi, studio, { kind: "person", person: adminUser.person }, "admin");
		await k.role(k.pi, r1, { kind: "person", person: adminUser.person }, "admin");

		let gameId!: GameId;
		await k.host.root(async (ctx) => {
			const ref = await ctx.get(RobotKind.contract, { workspace: k.pi, thing: r1 });
			const build = withTicks(ref, "build")!;
			const play = withTicks(ref, "play")!;

			// 1. saveGame rejects SyntaxError
			await assert.rejects(
				build.saveGame(
					{
						title: "Broken Syntax",
						emoji: "💥",
						html: "<!doctype html><html><body><script>function x( {</script></body></html>",
					},
					ctx,
				),
				/SyntaxError/i,
			);

			// 2. Save a valid game, then verify editGame validates COMPLETE post-edit HTML (rejects TDZ!)
			const baseHtml = `<!doctype html><html><body><canvas id="c"></canvas><script>
function render(items) {
  // MARKER
  const timeSec = performance.now() / 1000;
  return timeSec;
}
requestAnimationFrame(() => render([]));
</script></body></html>`;
			const saved = await build.saveGame({ title: "Clean Maze", emoji: "🏰", html: baseHtml }, ctx);
			gameId = saved.game;

			await assert.rejects(
				build.editGame(
					{
						game: gameId,
						oldText: "// MARKER",
						newText: "items.forEach(p => Math.sin(timeSec * 5));",
					},
					ctx,
				),
				/Temporal Dead Zone/i,
			);

			// 3. Report a runtime error and verify proposeUpgrade refuses to ship a broken upgrade to the kid!
			await play.reportErrors(
				{ game: gameId, errors: ["ReferenceError: Cannot access 'timeSec' before initialization"] },
				ctx,
			);
		}, context);

		await k.holding(adminUser, k.pi, studio, async (ref, ctx) => {
			await assert.rejects(
				ref.proposeUpgrade!(
					{
						robot: r1,
						game: gameId,
						gameTitle: "Clean Maze",
						featureTitle: "Frost Potion",
						featureSummary: "Freezes ghosts.",
						featureTags: ["frost"],
					},
					ctx,
				),
				/runtime errors/i,
			);
		});
	});

	it("enforces cross-lab isolation on StudioKind, cascades removeGame upgrades, and blocks SSRF URLs", async () => {
		const studio = await seededStudio();
		const r1 = await createRobot("Ada", "Byte", 8, "cyber");
		const r2 = await createRobot("Milo", "Nova", 11, "celestial");

		const editorA = await k.person("EditorA");
		const adminUser = await k.person("Admin");
		// editorA has Editor on Studio + r1, and only Viewer (read-only play) on r2!
		await k.role(k.pi, studio, { kind: "person", person: editorA.person }, "editor");
		await k.role(k.pi, r1, { kind: "person", person: editorA.person }, "editor");
		await k.role(k.pi, r2, { kind: "person", person: editorA.person }, "viewer");
		await k.role(k.pi, studio, { kind: "person", person: adminUser.person }, "admin");
		await k.role(k.pi, r1, { kind: "person", person: adminUser.person }, "admin");
		await k.role(k.pi, r2, { kind: "person", person: adminUser.person }, "admin");

		let g2!: GameId;
		await k.host.root(async (ctx) => {
			const ref2 = await ctx.get(RobotKind.contract, { workspace: k.pi, thing: r2 });
			g2 = (
				await withTicks(ref2, "build")!.saveGame({ title: "Nova Quest", emoji: "🚀", html: VALID_GAME_HTML }, ctx)
			).game;
		}, context);

		// editorA CAN configure r1, but is FORBIDDEN from configuring/participating/building/resetting on r2 (Viewer only)!
		await k.holding(editorA, k.pi, studio, async (ref, ctx) => {
			const bonus1 = await ref.grantBonusGames!({ robot: r1, delta: 1 }, ctx);
			assert.equal(bonus1.bonus, 1);
			await assert.rejects(ref.grantBonusGames!({ robot: r2, delta: 1 }, ctx), /requires configure permission/i);
			await assert.rejects(
				ref.setAutoImprove!({ robot: r2, game: g2, enabled: true }, ctx),
				/requires participate permission/i,
			);
			await assert.rejects(
				ref.addIdea!({ robot: r2, title: "Sneak Idea" }, ctx),
				/requires participate permission/i,
			);
			await assert.rejects(ref.triggerSurprise!({ robot: r2 }, ctx), /requires participate permission/i);
			await assert.rejects(
				ref.reportProviderError!({ robot: r2, detail: "spoofed" }, ctx),
				/requires participate permission/i,
			);
			await assert.rejects(
				ref.proposeUpgrade!(
					{
						robot: r2,
						game: g2,
						gameTitle: "Nova Quest",
						featureTitle: "Sneak",
						featureSummary: "Unauthorized upgrade.",
						featureTags: ["sneak"],
					},
					ctx,
				),
				/requires build permission/i,
			);
			await assert.rejects(ref.resetRobotContext!({ robot: r2 }, ctx), /requires configure permission/i);
		});

		// Participant on Studio + r1 CANNOT report studio-wide (robot: undefined) health alerts
		const kidOnly = await k.person("KidOnly");
		await k.role(k.pi, studio, { kind: "person", person: kidOnly.person }, "participant");
		await k.role(k.pi, r1, { kind: "person", person: kidOnly.person }, "participant");
		await k.holding(kidOnly, k.pi, studio, async (ref, ctx) => {
			await assert.rejects(
				ref.reportProviderError!({ detail: "global spoof" }, ctx),
				/requires configure permission/i,
			);
		});

		// Admin proposes upgrade on g2 with empty/symbol tags -> sanitized cleanly so decideUpgrade never wedges!
		await k.holding(adminUser, k.pi, studio, async (ref, ctx) => {
			const proposed = await ref.proposeUpgrade!(
				{
					robot: r2,
					game: g2,
					gameTitle: "Nova Quest",
					featureTitle: "Shield",
					featureSummary: "Adds energy shield.",
					featureTags: ["shield", "  ", "<>"],
				},
				ctx,
			);
			assert.deepEqual(proposed.featureTags, ["shield"]);
			const decided = await ref.decideUpgrade!({ robot: r2, upgrade: proposed.upgrade, keep: true }, ctx);
			assert.equal(decided.status, "kept");
			const before = await ref.snapshot!({}, ctx);
			assert.equal(before.upgrades.filter((u) => u.game === g2).length, 1);

			// SSRF protection on Studio sidecar settings
			await assert.rejects(
				ref.updateSettings!(
					{ sidecars: { assetApiUrl: "http://169.254.169.254/latest/meta-data", assetBaseUrl: "" } },
					ctx,
				),
				/invalid sidecars\.assetApiUrl/i,
			);
			await assert.rejects(
				ref.updateSettings!(
					{ sidecars: { assetApiUrl: "", assetBaseUrl: "https://cdn.example.com; script-src 'unsafe-eval'" } },
					ctx,
				),
				/invalid sidecars\.assetBaseUrl/i,
			);
		});

		await k.host.root(async (ctx) => {
			const ref2 = await ctx.get(RobotKind.contract, { workspace: k.pi, thing: r2 });
			await withTicks(ref2, "configure")!.removeGame({ game: g2 }, ctx);
		}, context);

		await k.holding(adminUser, k.pi, studio, async (ref, ctx) => {
			const after = await ref.snapshot!({}, ctx);
			assert.equal(after.upgrades.filter((u) => u.game === g2).length, 0);
		});

		// SpeechKind blocks SSRF cloud metadata URLs on makeThing
		await k.host.root(async (ctx) => {
			const ws = await ctx.get(Workspace, { workspace: k.pi });
			await assert.rejects(
				ws.makeThing!(
					{
						kind: SpeechKind.name,
						name: "Bad Speech",
						input: { url: "http://169.254.169.254/latest/meta-data" },
					},
					ctx,
				),
				/invalid speech service URL/i,
			);
		}, context);

		// Live Studio lists & cross-lab removeIdea isolation:
		// Admin adds ideas for both labs; live `ideas` watch streams them, while editorA (Viewer on r2) cannot delete r2's idea!
		let r2IdeaId!: import("../contract.ts").IdeaId;
		await k.holding(adminUser, k.pi, studio, async (ref, ctx) => {
			await ref.addIdea!({ robot: r1, title: "Ada Idea", emoji: "💡", tags: ["fun"], notes: "" }, ctx);
			const r2Idea = await ref.addIdea!(
				{ robot: r2, title: "Milo Idea", emoji: "🚀", tags: ["space"], notes: "" },
				ctx,
			);
			r2IdeaId = r2Idea.idea;
		});

		await k.holding(editorA, k.pi, studio, async (ref, ctx) => {
			const w = await ref.ideas!.watch(ctx);
			try {
				assert.ok(w.value.rows.some((i) => i.title === "Ada Idea"));
				assert.ok(w.value.rows.some((i) => i.title === "Milo Idea"));
			} finally {
				await w.stop();
			}
			// editorA has Editor on studio + r1, only Viewer on r2 -> cannot removeIdea on r2!
			assert.equal(ref.removeIdea, undefined);
		});

		await k.holding(adminUser, k.pi, studio, async (ref, ctx) => {
			await ref.removeIdea!({ robot: r2, idea: r2IdeaId }, ctx);
			const w = await ref.ideas!.watch(ctx);
			try {
				assert.ok(!w.value.rows.some((i) => i.idea === r2IdeaId));
			} finally {
				await w.stop();
			}
		});
	});

	it("enforces concurrent quota atomicity, multi-edit snapshot revert, kid-edit protection, windowKey stability, and settings redaction", async () => {
		const studio = await seededStudio();
		const r1 = await createRobot("Ada", "Byte", 8, "cyber");
		const kid = await k.person("Kid");
		const adminUser = await k.person("Admin");
		await k.role(k.pi, studio, { kind: "person", person: kid.person }, "participant");
		await k.role(k.pi, r1, { kind: "person", person: kid.person }, "participant");
		await k.role(k.pi, studio, { kind: "person", person: adminUser.person }, "admin");
		await k.role(k.pi, r1, { kind: "person", person: adminUser.person }, "admin");

		// 1. Settings redaction: admin configures blocklist & sidecars, participant receives redacted settings
		await k.holding(adminUser, k.pi, studio, async (ref, ctx) => {
			await ref.updateSettings!(
				{
					defaultDailyNewGamesLimit: 1,
					privacyBlocklist: ["SecretFamily"],
					sidecars: { assetApiUrl: "http://127.0.0.1:8012/api", assetBaseUrl: "/assets" },
				},
				ctx,
			);
		});
		await k.holding(kid, k.pi, studio, async (ref, ctx) => {
			const snap = await ref.snapshot!({}, ctx);
			assert.deepEqual(snap.settings.privacyBlocklist, []);
			assert.equal(snap.settings.sidecars.assetApiUrl, "");
		});

		// 2. Concurrent Promise.all new-game quota atomicity (limit = 1 -> strictly 1 succeeds, 2 rejected)
		const htmlOf = (n: number) => VALID_GAME_HTML.replace("Cosmic Bounce", `Race Game ${n}`);
		const results = await k.host.root(async (ctx) => {
			const ref = await ctx.get(RobotKind.contract, { workspace: k.pi, thing: r1 });
			const build = withTicks(ref, "build")!;
			return Promise.allSettled([
				build.saveGame({ title: "Race One", emoji: "1️⃣", html: htmlOf(1) }, ctx),
				build.saveGame({ title: "Race Two", emoji: "2️⃣", html: htmlOf(2) }, ctx),
				build.saveGame({ title: "Race Three", emoji: "3️⃣", html: htmlOf(3) }, ctx),
			]);
		}, context);
		const fulfilled = results.filter((r) => r.status === "fulfilled");
		assert.equal(fulfilled.length, 1, "exactly 1 concurrent saveGame must succeed with limit=1");
		const gameId = (fulfilled[0] as PromiseFulfilledResult<{ game: GameId }>).value.game;

		// 3. Multi-edit Auto-Improve Revert restores full pre-upgrade baseline (v1, NOT v2!), and protects newer kid edits!
		const v1Html = await k.host.root(async (ctx) => {
			const store = await ctx.get(ArcadeStore, {});
			const before = (await store.page({ robot: r1, game: gameId }, ctx))!.html;
			await store.setAutoImprove({ robot: r1, game: gameId, enabled: true, tags: ["arcade"] }, ctx);
			const claim1 = await store.claimOvernightRun(
				{ studio, robot: r1, game: gameId, windowKey: "2026-05-10@23" },
				ctx,
			);
			assert.equal(claim1.claimed, true);
			// Second claim in same window MUST fail atomically!
			const claim2 = await store.claimOvernightRun(
				{ studio, robot: r1, game: gameId, windowKey: "2026-05-10@23" },
				ctx,
			);
			assert.equal(claim2.claimed, false);
			// Apply TWO sequential edits during overnight run (v1 -> v2 -> v3)
			await store.editGame(
				{ robot: r1, game: gameId, oldText: "function loop()", newText: "// v2\nfunction loop()" },
				ctx,
			);
			await store.editGame({ robot: r1, game: gameId, oldText: "// v2", newText: "// v3-final" }, ctx);
			return before;
		}, context);

		await k.holding(adminUser, k.pi, studio, async (ref, ctx) => {
			const u1 = await ref.proposeUpgrade!(
				{
					robot: r1,
					game: gameId,
					gameTitle: "Race Game",
					featureTitle: "Turbo Boost",
					featureSummary: "Adds turbo boost.",
					featureTags: ["turbo"],
				},
				ctx,
			);
			await ref.decideUpgrade!({ robot: r1, upgrade: u1.upgrade, keep: false }, ctx);
		});

		await k.host.root(async (ctx) => {
			const store = await ctx.get(ArcadeStore, {});
			const restored = (await store.page({ robot: r1, game: gameId }, ctx))!.html;
			assert.equal(restored, v1Html, "Multi-edit Revert must restore original v1 pre-upgrade snapshot");

			// Propose another upgrade (v1 -> v2), then kid edits (v2 -> v3): Revert must refuse to clobber kid edit!
			await store.editGame(
				{ robot: r1, game: gameId, oldText: "function loop()", newText: "// upg\nfunction loop()" },
				ctx,
			);
		}, context);

		await k.holding(adminUser, k.pi, studio, async (ref, ctx) => {
			const u2 = await ref.proposeUpgrade!(
				{
					robot: r1,
					game: gameId,
					gameTitle: "Race Game",
					featureTitle: "Shield",
					featureSummary: "Adds shield.",
					featureTags: ["shield"],
				},
				ctx,
			);
			await k.host.root(async (ctx2) => {
				const store = await ctx2.get(ArcadeStore, {});
				await store.editGame({ robot: r1, game: gameId, oldText: "// upg", newText: "// kid-edit" }, ctx2);
			}, context);
			await assert.rejects(
				ref.decideUpgrade!({ robot: r1, upgrade: u2.upgrade, keep: false }, ctx),
				/modified after this upgrade/i,
			);
		});

		// 4. Midnight rollover stability for overnightWindowKey (23:55 and 00:15 next day -> same windowKey!)
		const kBefore = overnightWindowKey("UTC", 23, new Date("2026-05-10T23:55:00Z"));
		const kAfter = overnightWindowKey("UTC", 23, new Date("2026-05-11T00:15:00Z"));
		assert.equal(kBefore, "2026-05-10@23");
		assert.equal(kAfter, "2026-05-10@23");
	});
});
