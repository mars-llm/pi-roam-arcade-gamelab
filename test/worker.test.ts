// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Marsmensch <928334+Marsmensch@users.noreply.github.com>
// Unit & integration tests for worker.ts guardrails and live prompt sections.

import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { agentTool, BACKGROUND_CONTEXT as context, type SessionId, until, Workspace } from "@earendil-works/pi-roam/v1";
import { OneThing } from "@earendil-works/pi-roam/v1/server";
import { type KindServer, kindServer, within } from "@earendil-works/pi-roam/v1/testing";
import { type RobotId, RobotKind, type StudioId, StudioKind } from "../contract.ts";
import { arcadePlugin } from "../plugin.ts";
import { sanitizeAssetItem } from "../server/external-assets.ts";
import arcadeServer from "../server.ts";
import { stringList, toGameRow } from "../store/mappers.ts";
import { checkGameGuardrails, robotPromptSection, studioPromptSection } from "../worker.ts";

const ROOT = fileURLToPath(new URL("../", import.meta.url));

describe("worker.ts", () => {
	let k: KindServer<typeof StudioKind>;

	beforeEach(async () => {
		k = await kindServer({ name: arcadePlugin.name, root: ROOT, server: arcadeServer }, StudioKind, context);
	});
	afterEach(() => k.close());

	it("accepts clean zero-sidecar Canvas/Pixel Forge games and rejects unsafe or primitive-only builds", () => {
		const clean = `<!doctype html><html><body><canvas id="c"></canvas><script>${"// ok\n".repeat(400)}requestAnimationFrame(()=>{});</script></body></html>`;
		assert.equal(checkGameGuardrails(clean), null);

		const badStorage = `${clean}<script>localStorage.setItem("k","v")</script>`;
		assert.ok(checkGameGuardrails(badStorage)?.includes("localStorage"));

		const badFetch = `${clean}<script>fetch("https://example.com")</script>`;
		assert.ok(checkGameGuardrails(badFetch)?.includes("fetch"));

		const badBlur = `${clean}<script>ctx.filter="blur(4px)"</script>`;
		assert.ok(checkGameGuardrails(badBlur)?.includes("blur"));

		// Visual Craft Gate rejects large (> 4 KB) new games with zero real sprites/images
		const primitiveLarge = `<!doctype html><html><body><canvas id="c"></canvas><script>${"ctx.arc(10,10,5,0,6.28);\n".repeat(220)}requestAnimationFrame(()=>{});</script></body></html>`;
		assert.ok(checkGameGuardrails(primitiveLarge, 220, { requireVisualAssets: true })?.includes("VISUAL CRAFT GATE"));
		// Accepts SVG-only games in zero-sidecar mode (`requireRasterAssets: false`), rejects when raster catalog is required
		const svgOnlyLarge = `<!doctype html><html><body><svg></svg><svg></svg><canvas id="c"></canvas><script>${"ctx.fillRect(0,0,10,10);\n".repeat(220)}requestAnimationFrame(()=>{});</script></body></html>`;
		assert.equal(
			checkGameGuardrails(svgOnlyLarge, 220, { requireVisualAssets: true, requireRasterAssets: false }),
			null,
		);
		assert.ok(
			checkGameGuardrails(svgOnlyLarge, 220, { requireVisualAssets: true, requireRasterAssets: true })?.includes(
				"VISUAL CRAFT GATE",
			),
		);
		// Accepts large new games that load Pixel Forge or catalog sprites
		const forgedLarge = `${primitiveLarge}<script>const hero = new Image(); hero.src = "/x/arcade.gamelab/forge/pf-1234567890abcdef.png";</script>`;
		assert.equal(
			checkGameGuardrails(forgedLarge, 220, { requireVisualAssets: true, requireRasterAssets: true }),
			null,
		);

		// External asset sanitizer strips unknown sidecar fields (`hint`) and normalizes host-prefixed URLs
		const cleanItem = sanitizeAssetItem({
			kind: "image",
			pack: "pixel/greek-myth-olympus",
			name: "boss-zeus-hover",
			url: "https://example.local/assets/packs/extra/greek-myth-olympus/boss-zeus-hover.png",
			size: "134x160",
			hint: "[single-sprite, 134x160]",
		});
		assert.deepEqual(cleanItem, {
			kind: "image",
			pack: "pixel/greek-myth-olympus",
			name: "boss-zeus-hover",
			url: "/assets/packs/extra/greek-myth-olympus/boss-zeus-hover.png",
			size: "134x160",
		});
		assert.equal("hint" in (cleanItem as Record<string, unknown>), false);

		// Legacy raw array or missing tags/lists never produce undefined on GameRow structuredOutput
		assert.deepEqual(stringList({ items: ["retro", "pixel-art"] }), ["retro", "pixel-art"]);
		assert.deepEqual(stringList(["pixel-art", "cloud-hopper"]), ["pixel-art", "cloud-hopper"]);
		assert.deepEqual(stringList(null), []);
		assert.deepEqual(stringList(undefined), []);
		const mappedLegacy = toGameRow({
			game: "legacy01" as never,
			title: "Legacy Test",
			emoji: "🎮",
			hidden: false,
			size: 1024,
			undo: false,
			updatedAt: 1000 as never,
			tags: ["pixel-art", "retro"],
			autoImprove: false,
			lastRunAt: 0 as never,
			lastRunDateKey: "",
			lastRunOutcome: "idle",
			lastRunNote: "",
		});
		assert.deepEqual(mappedLegacy.tags, ["pixel-art", "retro"]);
	});

	it("renders age-adaptive robot and Studio prompt sections on live held things", async () => {
		const studio = await k.host.root(async (ctx) => {
			const seeded = await ctx.get(OneThing, { kind: StudioKind.name });
			await until(seeded.thing, (id) => id !== "", within("seeded studio", ctx));
			return seeded.thing.value as StudioId;
		}, context);

		const makeRobot = async (child: string, robot: string, age: number, language: string) =>
			k.host.root(async (ctx) => {
				const ws = await ctx.get(Workspace, { workspace: k.pi });
				const made = await ws.makeThing!(
					{
						kind: RobotKind.name,
						name: robot,
						input: {
							robot,
							child,
							age,
							language,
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

		const youngId = await makeRobot("Ada", "Pixel", 7, "en");
		const tweenId = await makeRobot("Milo", "Spark", 10, "de");
		const teenId = await makeRobot("Sam", "Nova", 14, "en");

		await k.host.root(async (ctx) => {
			for (const [id, expected] of [
				[
					youngId,
					[
						"Pixel",
						"Ada, 7 years old",
						"Young player",
						agentTool(StudioKind.name, "forge-sprite"),
						"pi__subagents__tools__spawn",
						"NEVER `prompt`",
					],
				],
				[tweenId, ["Spark", "Tween player", "German"]],
				[teenId, ["Nova", "Teen/older player"]],
			] as const) {
				const ref = await ctx.get(RobotKind.contract, { workspace: k.pi, thing: id });
				await until(ref.settings!, (s) => s !== undefined, within("robot settings", ctx));
				const rendered =
					(await robotPromptSection([{ thing: id, name: "Bot", from: null, ref } as never]).render(
						{} as never,
						ctx,
					)) ?? "";
				for (const needle of expected) {
					assert.ok(rendered.includes(needle), `Expected "${needle}" in rendered prompt`);
				}
				// Verify consistent flat tool naming (zero ambiguous `api("arcade__gamelab__...")` shorthands!)
				assert.ok(
					!rendered.includes('api("arcade__gamelab__'),
					"Prompt must use flat agentTool names, never api(...)",
				);
				const toolRefs = rendered.match(/arcade__gamelab__(?:robot|studio|lab|speech)__[a-z0-9_-]+/g) ?? [];
				assert.ok(toolRefs.length >= 10, "Prompt must include explicit flat arcade__gamelab__* tool names");
				const validTools = new Set([
					agentTool(RobotKind.name, "list"),
					agentTool(RobotKind.name, "read"),
					agentTool(RobotKind.name, "make"),
					agentTool(RobotKind.name, "rewrite"),
					agentTool(RobotKind.name, "edit"),
					agentTool(RobotKind.name, "undo"),
					agentTool(RobotKind.name, "open"),
					agentTool(RobotKind.name, "close"),
					agentTool(RobotKind.name, "errors"),
					agentTool(RobotKind.name, "assets"),
					agentTool(RobotKind.name, "asset-packs"),
					agentTool(StudioKind.name, "forge-sprite"),
					agentTool(StudioKind.name, "propose-upgrade"),
					agentTool(StudioKind.name, "record-preference"),
					agentTool(StudioKind.name, "add-idea"),
					agentTool(StudioKind.name, "audit"),
				]);
				for (const name of toolRefs) {
					assert.ok(validTools.has(name), `Unknown tool reference in prompt: ${name}`);
				}
				// Overnight Auto-Improve contract is reconciled (builder MUST NOT call open and MUST call propose-upgrade)
				assert.ok(
					rendered.includes("OVERNIGHT AUTO-IMPROVE") && rendered.includes("propose-upgrade"),
					"Prompt must reconcile overnight Auto-Improve builder contract",
				);
				// Zero-sidecar robot prompt must NOT unconditionally inject /assets/packs/ or gamelab-kit.min.js!
				assert.ok(
					!rendered.includes("/assets/packs/libs/gamelab-kit.min.js"),
					"robotPromptSection must not unconditionally reference external sidecar scripts",
				);
				// Volatile `Currently open` line must sit at the end to preserve prompt prefix caching
				assert.ok(rendered.trimEnd().endsWith("Currently open on the child's screen: none (your face shows)."));
			}

			// Effective per-lab dailyNewGamesLimit override is surfaced in robotPromptSection
			const youngRef = await ctx.get(RobotKind.contract, { workspace: k.pi, thing: youngId });
			await youngRef.setSettings!({ dailyNewGamesLimit: 5 }, ctx);
			await until(youngRef.settings!, (s) => s.dailyNewGamesLimit === 5, within("per-lab quota override", ctx));
			const withLabQuota =
				(await robotPromptSection([{ thing: youngId, name: "Bot", from: null, ref: youngRef } as never]).render(
					{} as never,
					ctx,
				)) ?? "";
			assert.ok(withLabQuota.includes("Effective per-lab daily new-game limit: 5 new games per day"));

			const sRef = await ctx.get(StudioKind.contract, { workspace: k.pi, thing: studio });
			await until(sRef.settings!, (s) => s !== undefined, within("studio settings", ctx));
			const sTxt =
				(await studioPromptSection([{ thing: studio, name: "Studio", from: null, ref: sRef } as never]).render(
					{} as never,
					ctx,
				)) ?? "";
			assert.ok(sTxt.includes("3 new games per day"));
			assert.ok(sTxt.includes("STRICT"));
			assert.ok(sTxt.includes(agentTool(StudioKind.name, "forge-sprite")));
			assert.ok(sTxt.includes("Zero-Sidecar mode"));
			assert.ok(
				!sTxt.includes("pixel/greek-myth-olympus"),
				"Zero-sidecar studio prompt must omit private pack list",
			);

			// Unlimited quota + external asset catalog sidecar prompt branches
			await sRef.updateSettings!(
				{
					defaultDailyNewGamesLimit: 0,
					sidecars: { assetApiUrl: "http://127.0.0.1:8012/api", assetBaseUrl: "/assets" },
				},
				ctx,
			);
			await until(
				sRef.settings!,
				(s) => s.defaultDailyNewGamesLimit === 0,
				within("unlimited studio settings", ctx),
			);
			const sUnlimited =
				(await studioPromptSection([{ thing: studio, name: "Studio", from: null, ref: sRef } as never]).render(
					{} as never,
					ctx,
				)) ?? "";
			assert.ok(sUnlimited.includes("unlimited new games per day"));
			assert.ok(sUnlimited.includes("External CC0 asset catalog IS ACTIVE"));
			assert.ok(sUnlimited.includes("*-sheet-4x4.png"));
			assert.ok(sUnlimited.includes("pixel/cute-critters-sky"));
			assert.ok(sUnlimited.includes("pixel/underwater-diving"));
		}, context);
	});

	it("exposes CSP-public assetBaseUrl while redacting assetApiUrl so agents see extCatalogActive === true (SEC-02)", async () => {
		const studio = await k.host.root(async (ctx) => {
			const seeded = await ctx.get(OneThing, { kind: StudioKind.name });
			await until(seeded.thing, (id) => id !== "", within("seeded studio", ctx));
			const studioId = seeded.thing.value as StudioId;
			const sRef = await ctx.get(StudioKind.contract, { workspace: k.pi, thing: studioId });
			await sRef.updateSettings!(
				{ sidecars: { assetApiUrl: "http://127.0.0.1:8012/api", assetBaseUrl: "/assets" } },
				ctx,
			);
			return studioId;
		}, context);

		const session = "sec02-agent-session" as SessionId;
		const labWs = await k.workspace(session);

		// Agent (non-root) caller holds StudioKind inside its child lab workspace:
		// internal `assetApiUrl` MUST remain redacted (""), while `assetBaseUrl` ("/assets") IS exposed!
		await k.holding({ kind: "worker", session }, labWs, studio, async (ref, ctx) => {
			await until(
				ref.settings!,
				(s) => s !== undefined && s.sidecars.assetBaseUrl === "/assets",
				within("redacted studio settings for agent", ctx),
			);
			assert.equal(ref.settings!.value.sidecars.assetApiUrl, "", "assetApiUrl must remain redacted for agents");
			assert.equal(
				ref.settings!.value.sidecars.assetBaseUrl,
				"/assets",
				"CSP-public assetBaseUrl must be exposed when assetApiUrl is configured",
			);
			const rendered =
				(await studioPromptSection([{ thing: studio, name: "Studio", from: null, ref } as never]).render(
					{} as never,
					ctx,
				)) ?? "";
			assert.ok(
				rendered.includes("External CC0 asset catalog IS ACTIVE at `/assets`"),
				"Agents must see extCatalogActive === true in studioPromptSection",
			);
			assert.ok(
				rendered.includes("gamelab-kit.min.js"),
				"Agents must see gamelab-kit.min.js when catalog is active",
			);
		});

		// When assetApiUrl is cleared (sidecar disabled), redacted callers must see assetBaseUrl === "" and Zero-Sidecar mode
		await k.host.root(async (ctx) => {
			const sRef = await ctx.get(StudioKind.contract, { workspace: k.pi, thing: studio });
			await sRef.updateSettings!({ sidecars: { assetApiUrl: "", assetBaseUrl: "/assets" } }, ctx);
		}, context);

		await k.holding({ kind: "worker", session }, labWs, studio, async (ref, ctx) => {
			await until(
				ref.settings!,
				(s) => s !== undefined && s.sidecars.assetBaseUrl === "",
				within("disabled sidecar settings for agent", ctx),
			);
			assert.equal(ref.settings!.value.sidecars.assetApiUrl, "");
			assert.equal(ref.settings!.value.sidecars.assetBaseUrl, "");
			const rendered =
				(await studioPromptSection([{ thing: studio, name: "Studio", from: null, ref } as never]).render(
					{} as never,
					ctx,
				)) ?? "";
			assert.ok(rendered.includes("Zero-Sidecar mode"));
		});
	});
});
