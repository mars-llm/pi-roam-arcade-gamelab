// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Marsmensch <928334+Marsmensch@users.noreply.github.com>
// Real Chromium browser page tests for StudioView (`arcade.gamelab.studio`) running on a real Pi Roam 1.12 server
// via `@earendil-works/pi-roam/v1/testing` (`openPage`).

import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { BACKGROUND_CONTEXT as context, PI_WORKSPACE, until, Workspace, withTicks } from "@earendil-works/pi-roam/v1";
import { OneThing } from "@earendil-works/pi-roam/v1/server";
import { BROWSER_SKIP, DESKTOP, openPage, owner, within } from "@earendil-works/pi-roam/v1/testing";
import { type RobotId, RobotKind, type StudioId, StudioKind, StudioView } from "../../contract.ts";
import { stageCleanPluginCopy } from "./plugin-copy.ts";

const VALID_GAME_HTML = `<!DOCTYPE html>
<html lang="en">
<head><meta charset="utf-8"><title>Star Hopper</title></head>
<body><canvas id="c" width="320" height="200"></canvas><script>
const canvas = document.getElementById("c");
const ctx = canvas.getContext("2d");
function loop() { ctx.clearRect(0, 0, 320, 200); requestAnimationFrame(loop); }
requestAnimationFrame(loop);
</script></body></html>`;

describe("StudioView (Pi Roam 1.12 openPage)", { skip: BROWSER_SKIP }, () => {
	let staged: { readonly dir: string; readonly cleanup: () => Promise<void> };

	before(async () => {
		staged = await stageCleanPluginCopy();
	});

	after(async () => {
		await staged?.cleanup();
	});

	it("renders N-lab overview, overnight upgrades, persists pipeline settings, and switches all 4 locales", async () => {
		const page = await openPage({ plugins: [staged.dir], as: owner, viewport: DESKTOP }, context);
		try {
			const piWs = await page.server.host.root(async (root) => {
				const pi = await root.get(Workspace, { workspace: PI_WORKSPACE });
				const info = await pi.info.watch(root);
				const ws = info.value.workspace;
				await info.stop();
				return ws;
			}, context);

			const studioId = await page.server.host.root(async (root) => {
				const one = await root.get(OneThing, { kind: StudioKind.name });
				await until(one.thing, (id) => id !== "", within("seeded studio", root));
				return one.thing.value as StudioId;
			}, context);

			await page.server.host.root(async (root) => {
				const pi = await root.get(Workspace, { workspace: piWs });
				const made = await withTicks(pi, "make")!.makeThing(
					{
						kind: RobotKind.name,
						name: "Robot",
						input: {
							robot: "Byte",
							child: "Ada",
							age: 8,
							language: "en",
							spokenRobotName: "",
							theme: "cyber",
							voice: null,
							listenPauseSec: 1.45,
							dailyNewGamesLimit: null,
							sources: [],
							model: null,
						},
					},
					root,
				);
				const robot = made.thing as RobotId;
				const robotRef = await root.get(RobotKind.contract, { workspace: piWs, thing: robot });
				const saved = await withTicks(robotRef, "build")!.saveGame(
					{ title: "Star Hopper", emoji: "🚀", html: VALID_GAME_HTML, tags: ["space"] },
					root,
				);
				const studioRef = await root.get(StudioKind.contract, { workspace: piWs, thing: studioId });
				await withTicks(studioRef, "participate")!.recordPreference({ robot, tag: "space-dash", delta: 3 }, root);
				await withTicks(studioRef, "participate")!.proposeUpgrade(
					{
						robot,
						game: saved.game,
						gameTitle: "Star Hopper",
						featureTitle: "Comet Shield",
						featureSummary: "A glowing shield blocks one meteor hit.",
						featureTags: ["shield"],
					},
					root,
				);
			}, context);

			await page.open(`/w/${piWs}/t/${studioId}?view=${StudioView}`);
			await page.browser.wait(
				`Boolean(document.querySelector('[data-arcade-studio]')) && document.body.textContent.includes('Ada · Byte') && document.body.textContent.includes('space-dash')`,
			);

			// Overnight tab
			await page.browser.click('[data-arcade-tab="overnight"]');
			await page.browser.wait(
				`document.body.textContent.includes('Comet Shield') && Boolean(document.querySelector('[data-arcade-run-overnight]'))`,
			);

			// Pipeline tab: edit daily new-game limit and save to real SQLite without clobbering input
			await page.browser.click('[data-arcade-tab="pipeline"]');
			await page.browser.wait(`Boolean(document.querySelector('[data-arcade-pipeline-section]'))`);
			await page.browser.evaluate(`(() => {
				const el = document.querySelector('[data-arcade-pipeline-section] input[type="number"]');
				const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
				setter.call(el, "5");
				el.dispatchEvent(new Event("input", { bubbles: true }));
				el.dispatchEvent(new Event("change", { bubbles: true }));
			})()`);
			await page.browser.evaluate(`(() => {
				const btn = [...document.querySelectorAll("button")].find((b) => b.textContent.includes("Save settings"));
				btn.click();
			})()`);
			await page.browser.wait(
				`document.body.textContent.includes('Saved') && document.querySelector('[data-arcade-pipeline-section] input[type="number"]')?.value === '5'`,
			);

			// Switch Studio UI across DE, ES, and JA
			await page.browser.click('[data-studio-locale="de"]');
			await page.browser.wait(
				`document.body.textContent.includes('Nacht- & Kontext-Zeitplan') && document.body.textContent.includes('Einstellungen sichern')`,
			);
			await page.browser.click('[data-studio-locale="es"]');
			await page.browser.wait(
				`document.body.textContent.includes('Horario nocturno y de contexto') && document.body.textContent.includes('Guardar ajustes')`,
			);
			await page.browser.click('[data-studio-locale="ja"]');
			await page.browser.wait(
				`document.body.textContent.includes('夜間バッチ・コンテキスト予定') && document.body.textContent.includes('設定を保存')`,
			);

			await page.browser.leave();
			assert.deepEqual(page.browser.errors, []);
		} finally {
			await page.close(context);
		}
	});
});
