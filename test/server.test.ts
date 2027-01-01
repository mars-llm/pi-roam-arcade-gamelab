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
import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
	type CallerKey,
	BACKGROUND_CONTEXT as context,
	type FollowObserver,
	type Host,
	type PiRoamPrincipal,
	type RefState,
	type SessionId,
	ThingsList,
	until,
	type Watchable,
	Workspace,
	type WorkspaceId,
	withTicks,
} from "@earendil-works/pi-roam/v1";
import { OneThing, type ServerRuntime } from "@earendil-works/pi-roam/v1/server";
import { AgentConversation, AgentKind, SessionControl } from "@earendil-works/pi-roam/v1/sessions";
import { type KindServer, kindServer, within } from "@earendil-works/pi-roam/v1/testing";
import { type GameId, type RobotId, RobotKind, SpeechKind, type StudioId, StudioKind } from "../contract.ts";
import { arcadePlugin } from "../plugin.ts";
import {
	createDailyResetTracker,
	overnightWindowKey,
	reconcileStaleOvernightRuns,
	runResetLabContexts,
	runScheduledDailyReset,
} from "../server/automation.ts";
import { HeldWorkspaceGives, PersonRobotAccess } from "../server/thing-studio.ts";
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
			const participate = withTicks(ref, "participate")!;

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
			await participate.reportErrors(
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
				/requires root Studio manage permission/i,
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

	it("restricts mutating show and reportErrors on RobotKind to participate (not viewer)", async () => {
		const kr = await kindServer({ name: arcadePlugin.name, root: ROOT, server: arcadeServer }, RobotKind, context);
		try {
			const r1 = await kr.host.root(async (ctx) => {
				const ws = await ctx.get(Workspace, { workspace: kr.pi });
				const made = await ws.makeThing!(
					{
						kind: RobotKind.name,
						name: "Byte",
						input: {
							robot: "Byte",
							child: "Ada",
							age: 8,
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
				return made.thing as RobotId;
			}, context);
			const viewerUser = await kr.person("ViewerUser");
			const partUser = await kr.person("PartUser");
			await kr.role(kr.pi, r1, { kind: "person", person: viewerUser.person }, "viewer");
			await kr.role(kr.pi, r1, { kind: "person", person: partUser.person }, "participant");

			await kr.holding(viewerUser, kr.pi, r1, async (ref) => {
				assert.ok(ref.gameUrl !== undefined);
				assert.equal(ref.show, undefined, "Viewer must not receive mutating show");
				assert.equal(ref.reportErrors, undefined, "Viewer must not receive mutating reportErrors");
			});
			await kr.holding(partUser, kr.pi, r1, async (ref) => {
				assert.ok(ref.show !== undefined, "Participant must receive show");
				assert.ok(ref.reportErrors !== undefined, "Participant must receive reportErrors");
			});
		} finally {
			await kr.close();
		}
	});

	it("enforces security & reliability fixes: blocklist redaction, root-admin gating, live stream isolation, hideGame showing, surprise close, and overnight rollback/idempotency", async () => {
		const studio = await seededStudio();
		const r1 = await createRobot("Ada", "Byte", 8, "cyber");
		const r2 = await createRobot("Milo", "Nova", 11, "celestial");

		const viewerUser = await k.person("ViewerUser");
		const participantUser = await k.person("ParticipantUser");
		const editorUser = await k.person("EditorUser");
		const adminNoR2 = await k.person("AdminNoR2");
		const rootAdmin = await k.person("RootAdmin");

		await k.role(k.pi, studio, { kind: "person", person: viewerUser.person }, "viewer");
		await k.role(k.pi, r1, { kind: "person", person: viewerUser.person }, "viewer");
		await k.role(k.pi, studio, { kind: "person", person: participantUser.person }, "participant");
		await k.role(k.pi, r1, { kind: "person", person: participantUser.person }, "participant");
		await k.role(k.pi, studio, { kind: "person", person: editorUser.person }, "editor");
		await k.role(k.pi, r1, { kind: "person", person: editorUser.person }, "editor");
		// adminNoR2 has manage on Studio + admin on r1, but ZERO access on r2 (unset k.person's default workspace editor role!)
		await k.role(k.pi, k.pi, { kind: "person", person: adminNoR2.person }, undefined);
		await k.role(k.pi, studio, { kind: "person", person: adminNoR2.person }, "admin");
		await k.role(k.pi, r1, { kind: "person", person: adminNoR2.person }, "admin");
		await k.role(k.pi, studio, { kind: "person", person: rootAdmin.person }, "admin");
		await k.role(k.pi, r1, { kind: "person", person: rootAdmin.person }, "admin");
		await k.role(k.pi, r2, { kind: "person", person: rootAdmin.person }, "admin");

		// 1. Remove canSeeAllLabs bypass: adminNoR2 sees r1 ideas ONLY on live stream (never r2!)
		await k.holding(rootAdmin, k.pi, studio, async (ref, ctx) => {
			await ref.updateSettings!(
				{
					privacyBlocklist: ["TopSecretWord"],
					sidecars: { assetApiUrl: "http://127.0.0.1:8012/api", assetBaseUrl: "/assets" },
				},
				ctx,
			);
			await ref.addIdea!({ robot: r1, title: "Visible R1 Idea" }, ctx);
			await ref.addIdea!({ robot: r2, title: "Hidden R2 Idea" }, ctx);
		});
		await k.holding(adminNoR2, k.pi, studio, async (ref, ctx) => {
			const w = await ref.ideas!.watch(ctx);
			try {
				assert.ok(w.value.rows.some((i) => i.title === "Visible R1 Idea"));
				assert.ok(
					!w.value.rows.some((i) => i.title === "Hidden R2 Idea"),
					"Live streams must enforce per-robot play ticks without canSeeAllLabs bypass",
				);
			} finally {
				await w.stop();
			}
		});

		// 2. Editor (configure, NOT root manage) gets redacted sensitive settings & cannot clear studio-wide alerts
		await k.holding(rootAdmin, k.pi, studio, async (ref, ctx) => {
			await ref.reportProviderError!({ detail: "HTTP 503 outage" }, ctx);
		});
		await k.holding(editorUser, k.pi, studio, async (ref, ctx) => {
			const snap = await ref.snapshot!({}, ctx);
			assert.deepEqual(snap.settings.privacyBlocklist, [], "Editor must not read global privacyBlocklist");
			assert.equal(snap.settings.sidecars.assetApiUrl, "", "Editor must not read internal assetApiUrl");
			await assert.rejects(ref.clearHealthAlert!({}, ctx), /requires root Studio manage permission/i);
			await assert.rejects(
				ref.reportProviderError!({ detail: "spoofed studio alert" }, ctx),
				/requires root Studio manage permission/i,
			);
		});

		// 3. Blocklist extraction oracle blocked for Viewer & Participant, and Audits.findings never stores raw terms
		const leakHtml = VALID_GAME_HTML.replace("Cosmic Bounce", "TopSecretWord Quest");
		await k.holding(viewerUser, k.pi, studio, async (ref, ctx) => {
			const res = await ref.auditHtml!({ html: leakHtml }, ctx);
			assert.ok(res.privacyLeaks.length > 0);
			assert.ok(
				!res.privacyLeaks.some((l) => l.includes("TopSecretWord")),
				"Viewer must not be able to extract raw privacyBlocklist terms via auditHtml",
			);
			const exp = await ref.prepareExport!({ slug: "quest", html: leakHtml }, ctx);
			assert.equal(exp.ok, false);
			assert.ok(!exp.privacyLeaks.some((l) => l.includes("TopSecretWord")));
		});
		await k.holding(participantUser, k.pi, studio, async (ref, ctx) => {
			const auditRow = await ref.recordAudit!({ robot: r1, gameTitle: "Quest", html: leakHtml }, ctx);
			assert.ok(auditRow.findings.length > 0);
			assert.ok(
				!auditRow.findings.some((f) => f.includes("TopSecretWord")),
				"Audits.findings must never persist raw personal blocklist terms",
			);
		});

		// 4. `hideGame(hidden: true)` clears `showing`; `saveGame` closes active surprise; `forgeSprite` rejects size 18
		let g1!: GameId;
		let g2!: GameId;
		await k.holding(rootAdmin, k.pi, studio, async (ref, ctx) => {
			await assert.rejects(
				ref.forgeSprite!({ kind: "autotile", size: 18 as never, material: "moss", seed: 1 }, ctx),
			);
			const surp = await ref.triggerSurprise!({ robot: r1, twist: "space cats" }, ctx);
			assert.equal(surp.status, "pending");
		});
		await k.host.root(async (ctx) => {
			const ref = await ctx.get(RobotKind.contract, { workspace: k.pi, thing: r1 });
			const build = withTicks(ref, "build")!;
			const cfg = withTicks(ref, "configure")!;
			g1 = (await build.saveGame({ title: "Space Cats", emoji: "🐱", html: VALID_GAME_HTML }, ctx)).game;
			g2 = (
				await build.saveGame(
					{ title: "Moon Hop", emoji: "🌙", html: VALID_GAME_HTML.replace("Cosmic Bounce", "Moon Hop") },
					ctx,
				)
			).game;
			await cfg.show({ game: g1 }, ctx);
			await cfg.hideGame({ game: g1, hidden: true }, ctx);
			const store = await ctx.get(ArcadeStore, {});
			const rRow = (await store.robots.one.page({ robot: r1 }, 1, ctx)).items[0]!;
			assert.equal(rRow.showing, "", "hideGame(hidden: true) must clear robots.showing");
			const sRows = (await store.surprises.ofStudio.page({ studio }, 20, ctx)).items;
			const catSurp = sRows.find((s) => s.twist === "space cats");
			assert.equal(catSurp?.status, "done", "saveGame must close active surprise");

			// Concurrent atomic patchRobotSettings merges non-overlapping fields cleanly
			await Promise.all([cfg.setSettings({ age: 9 }, ctx), cfg.setSettings({ theme: "forest" }, ctx)]);
			const afterPatch = (await store.robots.one.page({ robot: r1 }, 1, ctx)).items[0]!.settings;
			assert.equal(afterPatch.age, 9);
			assert.equal(afterPatch.theme, "forest");
		}, context);

		// 5. Overnight atomicity: max-1-per-robot claim, no-op proposeUpgrade rejected, watchdog guard & snapshot restore, idempotent Revert after undoGame
		await k.host.root(async (ctx) => {
			const store = await ctx.get(ArcadeStore, {});
			await store.hideGame({ robot: r1, game: g1, hidden: false }, ctx);
			await store.setAutoImprove({ robot: r1, game: g1, enabled: true, tags: ["cats"] }, ctx);
			await store.setAutoImprove({ robot: r1, game: g2, enabled: true, tags: ["moon"] }, ctx);

			const c1 = await store.claimOvernightRun({ studio, robot: r1, game: g1, windowKey: "2026-06-01@03" }, ctx);
			assert.equal(c1.claimed, true);
			// Second game on same robot must be refused while g1 is dispatched
			const c2 = await store.claimOvernightRun({ studio, robot: r1, game: g2, windowKey: "2026-06-01@03" }, ctx);
			assert.equal(c2.claimed, false);
			assert.match(c2.reason, /already in flight/i);

			// No-op proposeUpgrade (game unchanged vs overnight snapshot) MUST be rejected!
			await assert.rejects(
				store.proposeUpgrade(
					{
						studio,
						robot: r1,
						game: g1,
						gameTitle: "Space Cats",
						featureTitle: "No-op",
						featureSummary: "Nothing changed.",
						featureTags: ["noop"],
					},
					ctx,
				),
				/no changes detected/i,
			);

			// Partial edit then atomic failed abort restores original HTML!
			await store.editGame(
				{ robot: r1, game: g1, oldText: "function loop()", newText: "// partial-edit\nfunction loop()" },
				ctx,
			);
			const aborted = await store.recordOvernightRun(
				{
					robot: r1,
					game: g1,
					dateKey: "2026-06-01@03",
					outcome: "failed_error",
					note: "aborted",
					disarm: true,
					onlyIfDispatched: true,
					restoreSnapshot: true,
				},
				ctx,
			);
			assert.equal(aborted, true);
			const restoredPage = (await store.page({ robot: r1, game: g1 }, ctx))!;
			assert.equal(restoredPage.html, VALID_GAME_HTML, "Failed overnight run must atomically restore snapshot");

			// Re-arm, claim, edit, propose, then kid runs undoGame -> decideUpgrade(keep: false) stays idempotent!
			await store.setAutoImprove({ robot: r1, game: g1, enabled: true, tags: ["cats"] }, ctx);
			const c3 = await store.claimOvernightRun({ studio, robot: r1, game: g1, windowKey: "2026-06-02@03" }, ctx);
			assert.equal(c3.claimed, true);
			await store.editGame(
				{ robot: r1, game: g1, oldText: "function loop()", newText: "// jetpack\nfunction loop()" },
				ctx,
			);
			const upg = await store.proposeUpgrade(
				{
					studio,
					robot: r1,
					game: g1,
					gameTitle: "Space Cats",
					featureTitle: "Jetpack",
					featureSummary: "Adds jetpack boost.",
					featureTags: ["jetpack"],
				},
				ctx,
			);
			// Stale watchdog firing AFTER proposeUpgrade MUST NOT clobber "succeeded" outcome!
			const clobbered = await store.recordOvernightRun(
				{
					robot: r1,
					game: g1,
					dateKey: "2026-06-02@03",
					outcome: "failed_error",
					note: "stale watchdog",
					disarm: true,
					onlyIfDispatched: true,
					restoreSnapshot: true,
				},
				ctx,
			);
			assert.equal(clobbered, false);

			// Kid already ran undoGame back to beforeHtml -> Revert must succeed idempotently!
			await store.undoGame({ robot: r1, game: g1 }, ctx);
			const reverted = await store.decideUpgrade({ studio, robot: r1, upgrade: upg.upgrade, keep: false }, ctx);
			assert.equal(reverted.status, "reverted");
		}, context);

		// 6. Respect Studio `strictSandboxGuard: false` in `store.editGame` and `proposeUpgrade`
		await k.holding(rootAdmin, k.pi, studio, async (ref, ctx) => {
			await ref.updateSettings!({ strictSandboxGuard: false }, ctx);
		});
		await k.host.root(async (ctx) => {
			const store = await ctx.get(ArcadeStore, {});
			await store.editGame(
				{ robot: r1, game: g1, oldText: "function loop()", newText: "const ls = localStorage;\nfunction loop()" },
				ctx,
			);
		}, context);
		await k.holding(rootAdmin, k.pi, studio, async (ref, ctx) => {
			const u = await ref.proposeUpgrade!(
				{
					robot: r1,
					game: g1,
					gameTitle: "Space Cats",
					featureTitle: "Local Save",
					featureSummary: "Allowed when strictSandboxGuard is false.",
					featureTags: ["save"],
				},
				ctx,
			);
			assert.equal(u.status, "pending");
		});

		// 7. Reject ASCII control characters in child / robot names
		await k.host.root(async (ctx) => {
			const ws = await ctx.get(Workspace, { workspace: k.pi });
			await assert.rejects(
				ws.makeThing!(
					{
						kind: RobotKind.name,
						name: "BadBot",
						input: {
							robot: "Bad\nBot",
							child: "Ada",
							age: 8,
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
				),
			);
		}, context);
	});

	it("scopes StudioKind live streams across child Lab workspaces at PI_WORKSPACE and inside a child Lab (SEC-03)", async () => {
		const studio = await seededStudio();
		const labA = await k.workspace("sec03-lab-a" as SessionId);
		const labB = await k.workspace("sec03-lab-b" as SessionId);
		const rA = await createRobot("Ada", "ByteA", 8, "cyber", labA);
		const rB = await createRobot("Milo", "NovaB", 11, "celestial", labB);

		// parentA has viewer on Studio at k.pi + editor ONLY on labA (ZERO access on labB / rB)
		const parentA = await k.person("ParentA", labA);
		await k.role(k.pi, studio, { kind: "person", person: parentA.person }, "viewer");
		await k.role(labA, rA, { kind: "person", person: parentA.person }, "editor");

		// parentBoth has viewer on Studio at k.pi + editor on BOTH labA and labB
		const parentBoth = await k.person("ParentBoth", labA);
		await k.role(k.pi, studio, { kind: "person", person: parentBoth.person }, "viewer");
		await k.role(labA, rA, { kind: "person", person: parentBoth.person }, "editor");
		await k.role(labB, labB, { kind: "person", person: parentBoth.person }, "editor");
		await k.role(labB, rB, { kind: "person", person: parentBoth.person }, "editor");

		// Populate ALL 7 StudioKind live streams (dailyQuotas, ideas, upgrades, surprises, preferences, audits, health) for BOTH child labs
		await k.host.root(async (ctx) => {
			const store = await ctx.get(ArcadeStore, {});
			const refA = await ctx.get(RobotKind.contract, { workspace: labA, thing: rA });
			const refB = await ctx.get(RobotKind.contract, { workspace: labB, thing: rB });
			const gA = (
				await withTicks(refA, "build")!.saveGame({ title: "Lab A Game", emoji: "🎮", html: VALID_GAME_HTML }, ctx)
			).game;
			const gB = (
				await withTicks(refB, "build")!.saveGame({ title: "Lab B Game", emoji: "🚀", html: VALID_GAME_HTML }, ctx)
			).game;
			await store.addIdea(
				{ studio, robot: rA, title: "Child Lab A Idea", emoji: "💡", tags: ["a"], notes: "" },
				ctx,
			);
			await store.addIdea(
				{ studio, robot: rB, title: "Child Lab B Idea", emoji: "🔒", tags: ["b"], notes: "" },
				ctx,
			);
			await store.editGame(
				{ robot: rA, game: gA, oldText: "function loop()", newText: "// upg-a\nfunction loop()" },
				ctx,
			);
			await store.editGame(
				{ robot: rB, game: gB, oldText: "function loop()", newText: "// upg-b\nfunction loop()" },
				ctx,
			);
			await store.proposeUpgrade(
				{
					studio,
					robot: rA,
					game: gA,
					gameTitle: "Lab A Game",
					featureTitle: "Shield A",
					featureSummary: "A upgrade",
					featureTags: ["shield-a"],
				},
				ctx,
			);
			await store.proposeUpgrade(
				{
					studio,
					robot: rB,
					game: gB,
					gameTitle: "Lab B Game",
					featureTitle: "Shield B",
					featureSummary: "B upgrade",
					featureTags: ["shield-b"],
				},
				ctx,
			);
			await store.triggerSurprise({ studio, robot: rA, twist: "twist-a" }, ctx);
			await store.triggerSurprise({ studio, robot: rB, twist: "twist-b" }, ctx);
			await store.recordPreference({ studio, robot: rA, tag: "pref-a", delta: 2 }, ctx);
			await store.recordPreference({ studio, robot: rB, tag: "pref-b", delta: 2 }, ctx);
			await store.recordAudit(
				{ studio, robot: rA, gameTitle: "Lab A Game", html: VALID_GAME_HTML, extraBlocklist: [] },
				ctx,
			);
			await store.recordAudit(
				{ studio, robot: rB, gameTitle: "Lab B Game", html: VALID_GAME_HTML, extraBlocklist: [] },
				ctx,
			);
			await store.reportProviderError({ studio, robot: rB, detail: "HTTP 503 on B" }, ctx);
		}, context);

		// 1. At PI_WORKSPACE (k.pi), parentA MUST see all of rA's child-lab rows and NEVER see rB's rows or rB's health alert!
		await k.holding(parentA, k.pi, studio, async (ref, ctx) => {
			for (const [name, member] of [
				["dailyQuotas", ref.dailyQuotas!],
				["ideas", ref.ideas!],
				["upgrades", ref.upgrades!],
				["surprises", ref.surprises!],
				["preferences", ref.preferences!],
				["audits", ref.audits!],
			] as const) {
				const w = await member.watch(ctx);
				try {
					assert.ok(
						w.value.rows.some((row) => row.robot === rA),
						`StudioKind.${name} at PI_WORKSPACE must include visible child-lab rA`,
					);
					assert.ok(
						w.value.rows.every((row) => row.robot !== rB),
						`StudioKind.${name} at PI_WORKSPACE must exclude unauthorized child-lab rB`,
					);
				} finally {
					await w.stop();
				}
			}
			const hW = await ref.health!.watch(ctx);
			try {
				assert.equal(hW.value.robot, null, "Health alert for unauthorized child-lab rB must be masked");
			} finally {
				await hW.stop();
			}
		});

		// When health alert switches to visible child-lab rA, parentA at PI_WORKSPACE sees it live!
		await k.host.root(async (ctx) => {
			const store = await ctx.get(ArcadeStore, {});
			await store.reportProviderError({ studio, robot: rA, detail: "HTTP 503 on A" }, ctx);
		}, context);

		await k.holding(parentA, k.pi, studio, async (ref, ctx) => {
			const hW = await ref.health!.watch(ctx);
			try {
				assert.equal(hW.value.robot, rA, "Health alert for visible child-lab rA must appear at PI_WORKSPACE");
			} finally {
				await hW.stop();
			}
		});

		// 2. Inside child lab `labA`, even parentBoth (who has access to BOTH labA & labB) sees strictly labA's rows!
		await k.holding(parentBoth, labA, studio, async (ref, ctx) => {
			const w = await ref.ideas!.watch(ctx);
			try {
				assert.ok(w.value.rows.some((row) => row.robot === rA));
				assert.ok(
					w.value.rows.every((row) => row.robot === rA),
					"StudioKind viewed inside child labA must scope cleanly to labA",
				);
			} finally {
				await w.stop();
			}
		});
	});

	it("quantizes canonical FORGE_PATH and /assets/packs/ URLs (SEC-05) and blocks participants from setAutoImprove on hidden games (SEC-09)", async () => {
		const studio = await seededStudio();
		const r1 = await createRobot("Ada", "Byte", 8, "cyber");
		const adminUser = await k.person("Admin");
		const partUser = await k.person("Kid");
		await k.role(k.pi, studio, { kind: "person", person: adminUser.person }, "admin");
		await k.role(k.pi, r1, { kind: "person", person: adminUser.person }, "admin");
		await k.role(k.pi, studio, { kind: "person", person: partUser.person }, "participant");
		await k.role(k.pi, r1, { kind: "person", person: partUser.person }, "participant");

		// Generate a real forged PNG first to test both canonical FORGE_PATH and local HTTP /assets/packs/ quantization
		let forgedUrl = "";
		let forgedBytes = Buffer.alloc(0);
		await k.holding(adminUser, k.pi, studio, async (ref, ctx) => {
			const forged = await ref.forgeSprite!({ kind: "autotile", size: 16, material: "moss", seed: 11 }, ctx);
			forgedUrl = forged.url;
			await k.host.root(async (rootCtx) => {
				const store = await rootCtx.get(ArcadeStore, {});
				const b64 = await store.getForgedPng({ hash: forged.hash }, rootCtx);
				assert.ok(b64 !== null);
				forgedBytes = Buffer.from(b64, "base64");
			}, context);
		});

		const assetSrv = http.createServer((req, res) => {
			if (req.url === "/packs/hero/knight.png") {
				res.writeHead(200, { "Content-Type": "image/png" });
				res.end(forgedBytes);
				return;
			}
			res.writeHead(404);
			res.end();
		});
		await new Promise<void>((resolve) => assetSrv.listen(0, "127.0.0.1", resolve));
		const { port } = assetSrv.address() as AddressInfo;

		try {
			await k.holding(adminUser, k.pi, studio, async (ref, ctx) => {
				await ref.updateSettings!(
					{ sidecars: { assetApiUrl: `http://127.0.0.1:${port}/api`, assetBaseUrl: "/assets" } },
					ctx,
				);
				// SEC-05a: Canonical `/x/arcade.gamelab/forge/pf-<hash>.png` URL quantizes seamlessly
				const qForge = await ref.forgeSprite!({ kind: "quantize", sourcePath: forgedUrl, size: 16 }, ctx);
				assert.ok(qForge.hash.length === 16);
				// SEC-05b: Canonical `/assets/packs/...` URL strips `/assets/` prefix and quantizes seamlessly
				const qExt = await ref.forgeSprite!(
					{ kind: "quantize", sourcePath: "/assets/packs/hero/knight.png", size: 16 },
					ctx,
				);
				assert.ok(qExt.hash.length === 16);
			});
		} finally {
			await new Promise<void>((resolve) => assetSrv.close(() => resolve()));
		}

		// SEC-09: Participant cannot toggle setAutoImprove on a parent-hidden game, while Admin/Editor can
		const gameId = await k.host.root(async (ctx) => {
			const ref = await ctx.get(RobotKind.contract, { workspace: k.pi, thing: r1 });
			const g = (
				await withTicks(ref, "build")!.saveGame({ title: "Hidden Gem", emoji: "💎", html: VALID_GAME_HTML }, ctx)
			).game;
			await withTicks(ref, "configure")!.hideGame({ game: g, hidden: true }, ctx);
			return g;
		}, context);

		await k.holding(partUser, k.pi, studio, async (ref, ctx) => {
			await assert.rejects(
				ref.setAutoImprove!({ robot: r1, game: gameId, enabled: true }, ctx),
				/no game/i,
				"Participant must not toggle autoImprove on a parent-hidden game",
			);
		});
		await k.holding(adminUser, k.pi, studio, async (ref, ctx) => {
			const row = await ref.setAutoImprove!({ robot: r1, game: gameId, enabled: true }, ctx);
			assert.equal(row.autoImprove, true);
		});
	});

	it("handles empty-lab skip, busy compaction retry, <= 3 failure cap, and 402 abort in daily context reset (SEC-07)", async () => {
		const studio = await seededStudio();
		const rEmpty = await createRobot("EmptyKid", "BotEmpty", 8, "cyber");
		const rBusy = await createRobot("BusyKid", "BotBusy", 9, "forest");
		const r503 = await createRobot("OutageKid", "Bot503", 10, "celestial");
		const r402 = await createRobot("CreditsKid", "Bot402", 11, "cyber");

		await k.host.root(async (ctx) => {
			const store = await ctx.get(ArcadeStore, {});
			await store.setSession({ robot: rEmpty, session: "sess-empty" }, ctx);
			await store.setSession({ robot: rBusy, session: "sess-busy" }, ctx);
			await store.setSession({ robot: r503, session: "sess-503" }, ctx);
			await store.setSession({ robot: r402, session: "sess-402" }, ctx);

			let sendCalls = 0;
			let busyAttempt = 0;
			let outageCalls = 0;
			let creditsCalls = 0;

			const watchOf = <T>(value: T) => ({
				watch: async () => ({ value, stop: async () => {} }),
			});

			const mockRuntime = {
				value: {
					host: {
						root: async <T>(fn: (root: never) => Promise<T>) =>
							fn({
								get: async (contract: unknown, params: Record<string, unknown>) => {
									if (contract === ThingsList) {
										return { list: watchOf({ rows: [{ thing: `agent-${String(params.workspace)}` }] }) };
									}
									if (contract === AgentKind.contract) {
										const ws = String(params.workspace);
										if (ws === "sess-empty") {
											return { main: watchOf(null), conversations: watchOf({ rows: [] }) };
										}
										return {
											main: watchOf("main"),
											conversations: watchOf({
												rows: [{ conversation: "main", lastActivityAt: 1, run: { kind: "idle" } }],
											}),
										};
									}
									if (contract === AgentConversation) {
										const sess = String(params.session);
										return {
											compact: async () => {
												if (sess === "sess-busy") {
													busyAttempt++;
													if (busyAttempt === 1) throw new Error("compaction already running");
													return null;
												}
												if (sess === "sess-503") {
													outageCalls++;
													throw new Error("HTTP 503 service overloaded");
												}
												if (sess === "sess-402") {
													creditsCalls++;
													throw new Error("HTTP 402 payment required");
												}
												return null;
											},
										};
									}
									if (contract === SessionControl) {
										return {
											send: async () => {
												sendCalls++;
												return null;
											},
										};
									}
									throw new Error(`Unexpected contract in mock runtime: ${String(contract)}`);
								},
							} as never),
					},
				} as unknown as ServerRuntime,
			};

			// Direct check on runResetLabContexts: empty lab skipped without ctrl.send; busy compaction returns skipped (busy)
			const tracker = createDailyResetTracker();
			const win = "2026-06-15@05:00";

			const tick1 = await runScheduledDailyReset(tracker, mockRuntime, studio, win, ctx);
			assert.ok(tick1 !== null);
			assert.equal(sendCalls, 0, "Empty lab with mainConversation === null must NEVER call ctrl.send");
			assert.ok(tick1.skipped.some((s) => s.includes("EmptyKid (no conversation yet)")));
			assert.ok(tick1.doneRobotIds.includes(rEmpty), "Empty lab must be marked done for the window");
			assert.ok(tick1.skipped.some((s) => s.includes("BusyKid (busy)")));
			assert.ok(!tick1.doneRobotIds.includes(rBusy), "Busy compaction must NOT mark window done");
			assert.equal(outageCalls, 1);
			assert.equal(creditsCalls, 1);

			// Health alert was reported on failure (402 credits_depleted)
			const health1 = (await store.health.one.page({ studio }, 1, ctx)).items[0]!.health;
			assert.equal(health1.code, "credits_depleted");

			// Tick 2: rEmpty skipped (done), r402 aborted immediately after 402 (still 1 call!), rBusy now succeeds, r503 retries (2)
			const tick2 = await runScheduledDailyReset(tracker, mockRuntime, studio, win, ctx);
			assert.ok(tick2 !== null);
			assert.equal(sendCalls, 0);
			assert.equal(creditsCalls, 1, "HTTP 402 credits_depleted must abort immediately with zero retries");
			assert.equal(busyAttempt, 2, "Busy compaction must retry when idle");
			assert.ok(tick2.reset.includes("BusyKid"));
			assert.ok(tick2.doneRobotIds.includes(rBusy));
			assert.equal(outageCalls, 2);

			// Tick 3: r503 hits its 3rd and final attempt in this window
			const tick3 = await runScheduledDailyReset(tracker, mockRuntime, studio, win, ctx);
			assert.ok(tick3 !== null);
			assert.equal(outageCalls, 3);

			// Tick 4: ALL robots done/capped -> returns null and makes ZERO further calls!
			const tick4 = await runScheduledDailyReset(tracker, mockRuntime, studio, win, ctx);
			assert.equal(tick4, null, "Per-window failure cap (<= 3) must halt further retries");
			assert.equal(outageCalls, 3);
			assert.equal(creditsCalls, 1);
			assert.equal(sendCalls, 0);

			// Direct runResetLabContexts sanity check on filterRobot
			const directEmpty = await runResetLabContexts(mockRuntime, studio, rEmpty, ctx);
			assert.deepEqual(directEmpty.doneRobotIds, [rEmpty]);
			assert.equal(sendCalls, 0);
		}, context);
	});

	it("preserves kept overnight snapshots while busy, reconciles promptly when idle with undo, and protects post-timeout interactive edits (SEC-08 / H4)", async () => {
		const studio = await seededStudio();
		const r1 = await createRobot("Ada", "Byte", 8, "cyber");
		const origDateNow = Date.now;
		try {
			await k.host.root(async (ctx) => {
				const store = await ctx.get(ArcadeStore, {});
				await store.setSession({ robot: r1, session: "sess-h4" }, ctx);
				const ref = await ctx.get(RobotKind.contract, { workspace: k.pi, thing: r1 });
				const g1 = (
					await withTicks(ref, "build")!.saveGame({ title: "Grace Test", emoji: "⏳", html: VALID_GAME_HTML }, ctx)
				).game;

				let agentRunKind: "busy" | "idle" = "busy";
				const watchOf = <T>(value: T) => ({
					watch: async () => ({ value, stop: async () => {} }),
				});
				const mockRuntime = {
					value: {
						host: {
							root: async <T>(fn: (root: never) => Promise<T>) =>
								fn({
									get: async (contract: unknown) => {
										if (contract === ThingsList) {
											return { list: watchOf({ rows: [{ thing: "agent-h4" }] }) };
										}
										if (contract === AgentKind.contract) {
											return {
												main: watchOf("main"),
												conversations: watchOf({
													rows: [{ conversation: "main", lastActivityAt: 1, run: { kind: agentRunKind } }],
												}),
											};
										}
										throw new Error(`Unexpected contract: ${String(contract)}`);
									},
								} as never),
						},
					} as unknown as ServerRuntime,
				};

				const baseNow = origDateNow();
				Date.now = () => baseNow;

				// 1. Busy timeout keeps snapshot while agent stays busy, then reconciles promptly on idle WITH undo: true!
				await store.setAutoImprove({ robot: r1, game: g1, enabled: true, tags: ["arcade"] }, ctx);
				const claim = await store.claimOvernightRun(
					{ studio, robot: r1, game: g1, windowKey: "2026-06-20@03" },
					ctx,
				);
				assert.equal(claim.claimed, true);

				await store.editGame(
					{ robot: r1, game: g1, oldText: "function loop()", newText: "// partial-overnight\nfunction loop()" },
					ctx,
				);
				const timedOut = await store.recordOvernightRun(
					{
						robot: r1,
						game: g1,
						dateKey: "2026-06-20@03",
						outcome: "failed_error",
						note: "Overnight run timed out while still busy",
						disarm: true,
						onlyIfDispatched: true,
						keepSnapshot: true,
					},
					ctx,
				);
				assert.equal(timedOut, true);

				// While agent is STILL busy: reconcileStaleOvernightRuns preserves the kept snapshot (reconciles 0)
				Date.now = () => baseNow + 12 * 60_000;
				assert.equal(await reconcileStaleOvernightRuns(mockRuntime, studio, ctx), 0);
				assert.ok((await store.page({ robot: r1, game: g1 }, ctx))!.html.includes("// partial-overnight"));

				// Once agent becomes idle (even at t + 13m, NOT waiting 45m!): reconciles promptly AND preserves undo!
				agentRunKind = "idle";
				Date.now = () => baseNow + 13 * 60_000;
				assert.equal(await reconcileStaleOvernightRuns(mockRuntime, studio, ctx), 1);

				const restoredPage = (await store.page({ robot: r1, game: g1 }, ctx))!;
				assert.equal(
					restoredPage.html,
					VALID_GAME_HTML,
					"Reconciled kept overnight snapshot must restore beforeHtml",
				);
				const gameRow = (await store.games.ofRobot.page({ robot: r1 }, 10, ctx)).items.find((g) => g.game === g1);
				assert.equal(
					gameRow?.undo,
					true,
					"restoreOvernightSnapshot must preserve previous/undo so nothing is lost",
				);
				assert.deepEqual(await store.staleOvernightRuns({ maxAgeMs: 15 * 60_000 }, ctx), []);

				// Undo recovers the partial edit cleanly
				await store.undoGame({ robot: r1, game: g1 }, ctx);
				assert.ok((await store.page({ robot: r1, game: g1 }, ctx))!.html.includes("// partial-overnight"));

				// 2. H4 regression: human interactive edit after timeout clears kept snapshot & is NEVER overwritten!
				await store.saveGame(
					{
						robot: r1,
						game: g1,
						title: "Grace Test",
						emoji: "⏳",
						html: VALID_GAME_HTML,
						tags: [],
						enforceQuota: false,
					},
					ctx,
				);
				await store.setAutoImprove({ robot: r1, game: g1, enabled: true, tags: ["arcade"] }, ctx);
				assert.equal(
					(await store.claimOvernightRun({ studio, robot: r1, game: g1, windowKey: "2026-06-21@03" }, ctx))
						.claimed,
					true,
				);
				await store.editGame(
					{ robot: r1, game: g1, oldText: "function loop()", newText: "// overnight-v1b\nfunction loop()" },
					ctx,
				);
				assert.equal(
					await store.recordOvernightRun(
						{
							robot: r1,
							game: g1,
							dateKey: "2026-06-21@03",
							outcome: "failed_error",
							note: "Overnight run timed out while still busy",
							disarm: true,
							onlyIfDispatched: true,
							keepSnapshot: true,
						},
						ctx,
					),
					true,
				);

				// Human edits the game interactively via RobotKind.editGame (`caller.kind === "person"`) -> clears non-dispatched overnight snapshot!
				const parentPerson = await k.person("ParentEditor");
				await k.role(k.pi, r1, { kind: "person", person: parentPerson.person }, "editor");
				Date.now = () => baseNow + 16 * 60_000;
				await k.host.root(
					async (personCtx) => {
						const robotRef = await personCtx.get(RobotKind.contract, { workspace: k.pi, thing: r1 });
						await withTicks(robotRef, "build")!.editGame(
							{ game: g1, oldText: "// overnight-v1b", newText: "// human-interactive-v2" },
							personCtx,
						);
					},
					context,
					{ principal: parentPerson },
				);
				assert.deepEqual(
					await store.staleOvernightRuns({ maxAgeMs: 15 * 60_000 }, ctx),
					[],
					"Human interactive edit via RobotKind.editGame must clear non-dispatched overnight snapshot",
				);
				assert.equal(await reconcileStaleOvernightRuns(mockRuntime, studio, ctx), 0);
				assert.ok(
					(await store.page({ robot: r1, game: g1 }, ctx))!.html.includes("// human-interactive-v2"),
					"Human interactive edit must never be overwritten by overnight reconciliation",
				);

				// 3. M2 regression: late-busy agent (`clearOvernightSnapshot: false`) multi-edit after timeout preserves `v1` for BOTH proposeUpgrade AND idle rollback!
				await store.saveGame(
					{
						robot: r1,
						game: g1,
						title: "Grace Test",
						emoji: "⏳",
						html: VALID_GAME_HTML,
						tags: [],
						enforceQuota: false,
					},
					ctx,
				);
				await store.setAutoImprove({ robot: r1, game: g1, enabled: true, tags: ["arcade"] }, ctx);
				assert.equal(
					(await store.claimOvernightRun({ studio, robot: r1, game: g1, windowKey: "2026-06-21@04" }, ctx))
						.claimed,
					true,
				);
				assert.equal(
					await store.recordOvernightRun(
						{
							robot: r1,
							game: g1,
							dateKey: "2026-06-21@04",
							outcome: "failed_error",
							note: "Timed out while busy",
							disarm: true,
							onlyIfDispatched: true,
							keepSnapshot: true,
						},
						ctx,
					),
					true,
				);
				Date.now = () => baseNow + 17 * 60_000;
				// Agent performs TWO edits after watchdog timeout (`v1 -> v1.5 -> v2`) with `clearOvernightSnapshot: false`
				await store.editGame(
					{
						robot: r1,
						game: g1,
						oldText: "function loop()",
						newText: "// agent-late-v1.5\nfunction loop()",
						clearOvernightSnapshot: false,
					},
					ctx,
				);
				await store.editGame(
					{
						robot: r1,
						game: g1,
						oldText: "// agent-late-v1.5",
						newText: "// agent-late-v2",
						clearOvernightSnapshot: false,
					},
					ctx,
				);
				// 3a. Late `proposeUpgrade` still captures original `v1` (NOT half-edited `v1.5`) as Revert target!
				const lateUpg = await store.proposeUpgrade(
					{
						studio,
						robot: r1,
						game: g1,
						gameTitle: "Grace Test",
						featureTitle: "Late Boost",
						featureSummary: "Finished after watchdog.",
						featureTags: ["boost"],
					},
					ctx,
				);
				await store.decideUpgrade({ studio, robot: r1, upgrade: lateUpg.upgrade, keep: false }, ctx);
				assert.equal(
					(await store.page({ robot: r1, game: g1 }, ctx))!.html,
					VALID_GAME_HTML,
					"Late-busy multi-edit proposeUpgrade Revert must restore original v1",
				);

				// 3b. Late-busy agent multi-edit that aborts/idles WITHOUT calling proposeUpgrade still rolls back to `v1`!
				await store.setAutoImprove({ robot: r1, game: g1, enabled: true, tags: ["arcade"] }, ctx);
				assert.equal(
					(await store.claimOvernightRun({ studio, robot: r1, game: g1, windowKey: "2026-06-21@05" }, ctx))
						.claimed,
					true,
				);
				assert.equal(
					await store.recordOvernightRun(
						{
							robot: r1,
							game: g1,
							dateKey: "2026-06-21@05",
							outcome: "failed_error",
							note: "Timed out while busy",
							disarm: true,
							onlyIfDispatched: true,
							keepSnapshot: true,
						},
						ctx,
					),
					true,
				);
				Date.now = () => baseNow + 18 * 60_000;
				await store.editGame(
					{
						robot: r1,
						game: g1,
						oldText: "function loop()",
						newText: "// agent-abort-v1.5\nfunction loop()",
						clearOvernightSnapshot: false,
					},
					ctx,
				);
				await store.editGame(
					{
						robot: r1,
						game: g1,
						oldText: "// agent-abort-v1.5",
						newText: "// agent-abort-v2",
						clearOvernightSnapshot: false,
					},
					ctx,
				);
				agentRunKind = "idle";
				assert.equal(await reconcileStaleOvernightRuns(mockRuntime, studio, ctx), 1);
				assert.equal(
					(await store.page({ robot: r1, game: g1 }, ctx))!.html,
					VALID_GAME_HTML,
					"Idle rollback after late-busy agent multi-edit must restore original v1",
				);

				// 4. H4 defense-in-depth: post-timeout edit without `clearOvernightSnapshot: false` is protected from rollback!
				await store.saveGame(
					{
						robot: r1,
						game: g1,
						title: "Grace Test",
						emoji: "⏳",
						html: VALID_GAME_HTML,
						tags: [],
						enforceQuota: false,
					},
					ctx,
				);
				await store.setAutoImprove({ robot: r1, game: g1, enabled: true, tags: ["arcade"] }, ctx);
				assert.equal(
					(await store.claimOvernightRun({ studio, robot: r1, game: g1, windowKey: "2026-06-22@03" }, ctx))
						.claimed,
					true,
				);
				await store.editGame(
					{ robot: r1, game: g1, oldText: "function loop()", newText: "// overnight-v1c\nfunction loop()" },
					ctx,
				);
				assert.equal(
					await store.recordOvernightRun(
						{
							robot: r1,
							game: g1,
							dateKey: "2026-06-22@03",
							outcome: "failed_error",
							note: "Timed out while busy",
							disarm: true,
							onlyIfDispatched: true,
							keepSnapshot: true,
						},
						ctx,
					),
					true,
				);
				Date.now = () => baseNow + 20 * 60_000;
				await store.editGame(
					{ robot: r1, game: g1, oldText: "// overnight-v1c", newText: "// post-timeout-edit-v3" },
					ctx,
				);
				assert.equal(
					await store.restoreOvernightSnapshot({ robot: r1, game: g1 }, ctx),
					false,
					"restoreOvernightSnapshot must refuse to clobber post-timeout edits",
				);
				assert.ok((await store.page({ robot: r1, game: g1 }, ctx))!.html.includes("// post-timeout-edit-v3"));
			}, context);
		} finally {
			Date.now = origDateNow;
		}
	});

	it("blocks participants from decideUpgrade on hidden games (M3) and fails closed in HeldWorkspaceGives / PersonRobotAccess (M1)", async () => {
		const studio = await seededStudio();
		const r1 = await createRobot("Ada", "Byte", 8, "cyber");
		const adminUser = await k.person("AdminM3");
		const partUser = await k.person("KidM3");
		await k.role(k.pi, studio, { kind: "person", person: adminUser.person }, "admin");
		await k.role(k.pi, r1, { kind: "person", person: adminUser.person }, "admin");
		await k.role(k.pi, studio, { kind: "person", person: partUser.person }, "participant");
		await k.role(k.pi, r1, { kind: "person", person: partUser.person }, "participant");

		// M3: Create game, apply edit, propose upgrade, then parent hides game -> participant cannot decideUpgrade!
		const { gameId, upgradeId } = await k.host.root(async (ctx) => {
			const store = await ctx.get(ArcadeStore, {});
			const ref = await ctx.get(RobotKind.contract, { workspace: k.pi, thing: r1 });
			const g = (
				await withTicks(ref, "build")!.saveGame({ title: "Secret Maze", emoji: "🗝️", html: VALID_GAME_HTML }, ctx)
			).game;
			await store.editGame(
				{ robot: r1, game: g, oldText: "function loop()", newText: "// upgraded\nfunction loop()" },
				ctx,
			);
			const upg = await store.proposeUpgrade(
				{
					studio,
					robot: r1,
					game: g,
					gameTitle: "Secret Maze",
					featureTitle: "Power Shield",
					featureSummary: "Adds a power shield.",
					featureTags: ["shield"],
				},
				ctx,
			);
			await withTicks(ref, "configure")!.hideGame({ game: g, hidden: true }, ctx);
			return { gameId: g, upgradeId: upg.upgrade };
		}, context);

		await k.holding(partUser, k.pi, studio, async (ref, ctx) => {
			await assert.rejects(
				ref.decideUpgrade!({ robot: r1, upgrade: upgradeId, keep: false }, ctx),
				/no upgrade/i,
				"Participant must not decideUpgrade on a parent-hidden game",
			);
		});

		// Verify HTML was NOT reverted and Admin with configure CAN still decide it
		await k.host.root(async (ctx) => {
			const store = await ctx.get(ArcadeStore, {});
			assert.ok((await store.page({ robot: r1, game: gameId }, ctx))!.html.includes("// upgraded"));
		}, context);
		await k.holding(adminUser, k.pi, studio, async (ref, ctx) => {
			const decided = await ref.decideUpgrade!({ robot: r1, upgrade: upgradeId, keep: true }, ctx);
			assert.equal(decided.status, "kept");
		});

		// M1: Unit regression tests on HeldWorkspaceGives & PersonRobotAccess fail-closed edge cases
		const makeFakeWatch = <T>(initial: T) => {
			let handler: ((call: { kind: string; value?: T }) => Promise<void> | void) | undefined;
			const closed = Promise.withResolvers<{ kind: string }>();
			const watch = {
				value: initial,
				start: (cb: (call: { kind: string; value?: T }) => Promise<void> | void) => {
					handler = cb;
				},
				stop: async () => {
					closed.resolve({ kind: "stopped" });
				},
				closed: closed.promise,
			};
			return {
				watch,
				emit: async (call: { kind: string; value?: T }) => {
					if (call.kind === "value") watch.value = call.value as T;
					await handler?.(call);
				},
				closeWith: (kind: string) => closed.resolve({ kind }),
			};
		};

		// M1a: Dead #answersWatch MUST NOT be resurrected by a subsequent `state.kind === "live"` (via error OR closed)
		const answersW1 = makeFakeWatch<Record<string, { ticks: string[] }>>({ [r1]: { ticks: ["play"] } });
		const stateW1 = makeFakeWatch<RefState>({ kind: "live" } as unknown as RefState);
		const fakeHost1 = {
			hold: () => ({
				answers: { watch: async () => answersW1.watch },
				state: { watch: async () => stateW1.watch },
				release: () => {},
			}),
		} as unknown as Host<PiRoamPrincipal>;
		const held1 = new HeldWorkspaceGives(fakeHost1, k.pi, "p:test" as unknown as CallerKey, () => {}, context);
		await held1.settled;
		assert.deepEqual(held1.answers[r1]?.ticks, ["play"]);
		await answersW1.emit({ kind: "error" });
		assert.deepEqual(held1.answers, {}, "answersWatch error must fail closed to EMPTY_ANSWERS");
		await stateW1.emit({ kind: "value", value: { kind: "failed" } as unknown as RefState });
		await stateW1.emit({ kind: "value", value: { kind: "live" } as unknown as RefState });
		assert.deepEqual(
			held1.answers,
			{},
			"Subsequent state.kind === 'live' must NOT resurrect dead #answersWatch stale value",
		);
		held1.release();

		// Also verify watch.closed (non-stopped/non-aborted) clears #answersWatch and blocks resurrection
		const answersW1b = makeFakeWatch<Record<string, { ticks: string[] }>>({ [r1]: { ticks: ["play"] } });
		const stateW1b = makeFakeWatch<RefState>({ kind: "live" } as unknown as RefState);
		const fakeHost1b = {
			hold: () => ({
				answers: { watch: async () => answersW1b.watch },
				state: { watch: async () => stateW1b.watch },
				release: () => {},
			}),
		} as unknown as Host<PiRoamPrincipal>;
		const held1b = new HeldWorkspaceGives(fakeHost1b, k.pi, "p:test" as unknown as CallerKey, () => {}, context);
		await held1b.settled;
		answersW1b.closeWith("ended");
		await new Promise((r) => setTimeout(r, 10));
		assert.deepEqual(held1b.answers, {}, "answersWatch closed must fail closed to EMPTY_ANSWERS");
		await stateW1b.emit({ kind: "value", value: { kind: "failed" } as unknown as RefState });
		await stateW1b.emit({ kind: "value", value: { kind: "live" } as unknown as RefState });
		assert.deepEqual(held1b.answers, {}, "state live after answersWatch closed must stay EMPTY_ANSWERS");
		held1b.release();

		// M1b: #followAnswers MUST NOT publish initial watch.value when #stateWatch is already `failed`
		const answersReady = Promise.withResolvers<typeof answersW1.watch>();
		const stateW2 = makeFakeWatch<RefState>({ kind: "failed" } as unknown as RefState);
		const fakeHost2 = {
			hold: () => ({
				answers: { watch: () => answersReady.promise },
				state: { watch: async () => stateW2.watch },
				release: () => {},
			}),
		} as unknown as Host<PiRoamPrincipal>;
		const held2 = new HeldWorkspaceGives(fakeHost2, k.pi, "p:test" as unknown as CallerKey, () => {}, context);
		await new Promise((r) => setTimeout(r, 10));
		const answersW2 = makeFakeWatch<Record<string, { ticks: string[] }>>({ [r1]: { ticks: ["play"] } });
		answersReady.resolve(answersW2.watch);
		await held2.settled;
		await new Promise((r) => setTimeout(r, 10));
		assert.deepEqual(
			held2.answers,
			{},
			"#followAnswers must stay fail-closed when #stateWatch is already failed/ended",
		);
		held2.release();

		// M1c: targetsWatch error/close in PersonRobotAccess must clear #robots and notify observer with `[]`
		const targetsW = makeFakeWatch<readonly { robot: RobotId; workspace: WorkspaceId }[]>([
			{ robot: r1, workspace: k.pi },
		]);
		const answersW3 = makeFakeWatch<Record<string, { ticks: string[] }>>({ [r1]: { ticks: ["play"] } });
		const stateW3 = makeFakeWatch<RefState>({ kind: "live" } as unknown as RefState);
		const fakeHost3 = {
			hold: () => ({
				answers: { watch: async () => answersW3.watch },
				state: { watch: async () => stateW3.watch },
				release: () => {},
			}),
		} as unknown as Host<PiRoamPrincipal>;
		const observed: RobotId[][] = [];
		const fakeObserver = {
			advance: (ev: { value: RobotId[] }) => {
				observed.push(ev.value);
			},
		} as unknown as FollowObserver<unknown>;
		const fakeTargets = {
			watch: async () => targetsW.watch,
		} as unknown as Watchable<readonly { robot: RobotId; workspace: WorkspaceId }[]>;
		const access = new PersonRobotAccess(fakeHost3, fakeTargets, "p:test" as unknown as CallerKey, fakeObserver);
		const attachment = await access.attach(context);
		assert.deepEqual(attachment.value, [r1]);
		await targetsW.emit({ kind: "error" });
		assert.deepEqual(observed.at(-1), [], "targetsWatch error must fail closed to empty robot list");
		attachment.detach();

		// L1a: watch.closed rejection must fail closed via #closeAnswersWatch() without unhandled rejection
		const closedRej = Promise.withResolvers<{ kind: string }>();
		const answersW4 = makeFakeWatch<Record<string, { ticks: string[] }>>({ [r1]: { ticks: ["play"] } });
		answersW4.watch.closed = closedRej.promise;
		const stateW4 = makeFakeWatch<RefState>({ kind: "live" } as unknown as RefState);
		const fakeHost4 = {
			hold: () => ({
				answers: { watch: async () => answersW4.watch },
				state: { watch: async () => stateW4.watch },
				release: () => {},
			}),
		} as unknown as Host<PiRoamPrincipal>;
		const held4 = new HeldWorkspaceGives(fakeHost4, k.pi, "p:test" as unknown as CallerKey, () => {}, context);
		await held4.settled;
		assert.deepEqual(held4.answers[r1]?.ticks, ["play"]);
		closedRej.reject(new Error("watch closed boom"));
		await new Promise((r) => setTimeout(r, 10));
		assert.deepEqual(held4.answers, {}, "watch.closed rejection must fail closed to EMPTY_ANSWERS");
		held4.release();

		// L1b: #followState attach failure when !#released must set #stateFailed = true and notify changed
		let changedCount = 0;
		const answersW5 = makeFakeWatch<Record<string, { ticks: string[] }>>({ [r1]: { ticks: ["play"] } });
		const fakeHost5 = {
			hold: () => ({
				answers: { watch: async () => answersW5.watch },
				state: {
					watch: async () => {
						throw new Error("state watch attach failed");
					},
				},
				release: () => {},
			}),
		} as unknown as Host<PiRoamPrincipal>;
		const held5 = new HeldWorkspaceGives(
			fakeHost5,
			k.pi,
			"p:test" as unknown as CallerKey,
			() => {
				changedCount++;
			},
			context,
		);
		await held5.settled;
		await new Promise((r) => setTimeout(r, 10));
		assert.deepEqual(held5.answers, {}, "#followState attach failure must fail closed to EMPTY_ANSWERS");
		assert.ok(changedCount >= 1, "#followState attach failure must notify observer");
		held5.release();
	});
});
