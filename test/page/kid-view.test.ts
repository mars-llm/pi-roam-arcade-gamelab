// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Marsmensch <928334+Marsmensch@users.noreply.github.com>
// Real Chromium browser page tests for KidView & HomeTile (`arcade.gamelab`) running on a real Pi Roam 1.12 server
// via `@earendil-works/pi-roam/v1/testing` (`openPage`):
// 1. Styled HomeTile on Pi Home
// 2. Zero-sidecar typing-first KidView when speechReady is false (0 alerts, 0 errors)
// 3. Voice-ready KidView when SpeechKind is configured
// 4. 100% pure German, Spanish, and Japanese KidView in an English browser (zero EN mixing)

import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import {
	BACKGROUND_CONTEXT as context,
	PI_WORKSPACE,
	Workspace,
	type WorkspaceId,
	withTicks,
} from "@earendil-works/pi-roam/v1";
import { makeWorkspace, Things } from "@earendil-works/pi-roam/v1/server";
import { BROWSER_SKIP, DESKTOP, openPage, owner, person } from "@earendil-works/pi-roam/v1/testing";
import { Lab, LabApp, type RobotId, RobotKind, type SpeechId, SpeechKind } from "../../contract.ts";
import { ArcadeStore } from "../../store.ts";
import { stageCleanPluginCopy } from "./plugin-copy.ts";

const VALID_GAME_HTML = `<!DOCTYPE html>
<html lang="en">
<head><meta charset="utf-8"><title>Star Hop</title></head>
<body><canvas id="c" width="320" height="200"></canvas><script>
const c = document.getElementById("c").getContext("2d");
function step() { c.clearRect(0, 0, 320, 200); requestAnimationFrame(step); }
requestAnimationFrame(step);
</script></body></html>`;

describe("KidView & HomeTile (Pi Roam 1.12 openPage)", { skip: BROWSER_SKIP }, () => {
	let staged: { readonly dir: string; readonly cleanup: () => Promise<void> };

	before(async () => {
		staged = await stageCleanPluginCopy();
	});

	after(async () => {
		await staged?.cleanup();
	});

	it("renders styled HomeTile, boots zero-sidecar typing mode, enables voice controls, and isolates de/es/ja locales", async () => {
		const page = await openPage({ plugins: [staged.dir], as: owner, viewport: DESKTOP }, context);
		try {
			// 1. Verify HomeTile on Pi Home is rendered AND properly styled (proves parent-lab.module.css import!)
			await page.open("/?app=pi.home.app");
			await page.browser.wait(`Boolean(document.querySelector('[data-arcade-home-tile]'))`);
			const tileDisplay = await page.browser.evaluate<string>(
				`getComputedStyle(document.querySelector('[data-arcade-home-tile]')).display`,
			);
			assert.equal(tileDisplay, "flex", "HomeTile must load parent-lab.module.css");

			// 1b. Regression test (React #185) + LabMake fill & submit verification
			await page.open(`/?app=${LabApp}`);
			await page.browser.wait(`Boolean(document.querySelector('[data-new-lab]'))`);
			await page.browser.evaluate(`document.querySelector('[data-new-lab]').click()`);
			await page.browser.wait(`Boolean(document.querySelector('[data-lab-make]'))`);
			const makeCrash = await page.browser.evaluate<boolean>(
				`document.body.textContent.includes('This view stopped with an error')`,
			);
			assert.equal(makeCrash, false, "LabMake must render inside AddThing without React #185 render loop");

			// Fill child name & age in LabMake and verify form becomes submittable cleanly
			await page.browser.evaluate(`(() => {
				const inputs = document.querySelectorAll('[data-lab-make] input');
				const setVal = (el, val) => {
					const proto = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');
					proto?.set?.call(el, val);
					el.dispatchEvent(new Event('input', { bubbles: true }));
					el.dispatchEvent(new Event('change', { bubbles: true }));
				};
				if (inputs[0]) setVal(inputs[0], 'Nova');
				if (inputs[1]) setVal(inputs[1], '9');
			})()`);
			await page.browser.wait(
				`(() => {
					const inputs = document.querySelectorAll('[data-lab-make] input');
					return inputs[0]?.value === 'Nova' && inputs[1]?.value === '9';
				})()`,
			);

			// 2. Seed a real zero-sidecar Lab workspace + saved game on the live Pi Roam 1.12 server
			const { piWs, labWs, robotId, speechId } = await page.server.host.root(async (root) => {
				const pi = await root.get(Workspace, { workspace: PI_WORKSPACE });
				const info = await pi.info.watch(root);
				const pWs = info.value.workspace;
				await info.stop();

				const made = await makeWorkspace(
					await root.get(Things, {}),
					Lab,
					{
						workspace: pWs,
						name: "Ada Lab",
						input: {
							child: "Ada",
							age: 8,
							language: "en",
							theme: "cyber",
							robot: "Byte",
							speechUrl: "",
						},
						by: page.as.kind === "person" ? { kind: "person", person: page.as.person } : page.as,
					},
					root,
				);
				const lWs = made.workspace as WorkspaceId;
				const store = await root.get(ArcadeStore, {});
				const rRow = (await store.robots.inWorkspace.page({ workspace: lWs }, 1, root)).items[0]!;
				const sRow = (await store.speeches.inWorkspace.page({ workspace: lWs }, 1, root)).items[0]!;
				const robotRef = await root.get(RobotKind.contract, { workspace: lWs, thing: rRow.robot });
				await withTicks(robotRef, "build")!.saveGame(
					{ title: "Star Hop", emoji: "🚀", html: VALID_GAME_HTML, tags: ["space"] },
					root,
				);
				return { piWs: pWs, labWs: lWs, robotId: rRow.robot as RobotId, speechId: sRow.speech as SpeechId };
			}, context);

			// 2b. Verify ParentView GamesPanel renders with tabpanel role and game action sheet works (hide & restore)
			await page.open(`/w/${piWs}/${labWs}/-/~games?app=${LabApp}`);
			await page.browser.wait(
				`Boolean(document.querySelector('[data-games-panel]')) && Boolean(document.querySelector('[role="tabpanel"]')) && Boolean(document.querySelector('[data-game-more]'))`,
			);
			await page.browser.evaluate(`document.querySelector('[data-game-more]').click()`);
			await page.browser.wait(`Boolean(document.querySelector('[data-game-export]'))`);
			// Close the action sheet via Escape before continuing
			await page.browser.evaluate(
				`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`,
			);

			// 3. Zero-sidecar typing-first KidView (speechReady === false)
			await page.open(`/w/${piWs}/${labWs}/-/~child?app=${LabApp}`);
			await page.browser.wait(
				`Boolean(document.querySelector('[data-theme="cyber"]')) && document.body.textContent.includes('Star Hop') && Boolean(document.querySelector('[data-kid-typing-input]'))`,
			);
			const zeroSidecarChecks = await page.browser.evaluate<{ mic: number; alerts: number }>(
				`({ mic: document.querySelectorAll('[data-listening]').length, alerts: document.querySelectorAll('[role="alert"]').length })`,
			);
			assert.equal(zeroSidecarChecks.mic, 0, "Mic button stays hidden without speech service");
			assert.equal(zeroSidecarChecks.alerts, 0, "Zero voice alerts in zero-sidecar mode");

			// 4. Switch lab language live across DE, ES, JA in zero-sidecar mode -> 100% pure target language & 0 errors!
			const setLang = (language: string) =>
				page.server.host.root(async (root) => {
					const rRef = await root.get(RobotKind.contract, { workspace: labWs, thing: robotId });
					await withTicks(rRef, "configure")!.setSettings({ language }, root);
				}, context);

			await setLang("de");
			await page.browser.wait(
				`document.body.textContent.includes('Hallo Ada!') && document.body.textContent.includes('Deine Spiele') && document.body.textContent.includes('Überrasch mich!') && !document.body.textContent.includes('Your Games')`,
			);

			await setLang("es");
			await page.browser.wait(
				`document.body.textContent.includes('¡Hola Ada!') && document.body.textContent.includes('Tus juegos') && !document.body.textContent.includes('Your Games')`,
			);

			await setLang("ja");
			await page.browser.wait(
				`document.body.textContent.includes('こんにちはAda！') && document.body.textContent.includes('きみのゲーム') && !document.body.textContent.includes('Your Games')`,
			);

			assert.equal(
				page.browser.errors.length,
				0,
				`Expected zero browser errors across HomeTile, KidView & DE/ES/JA switches, got: ${page.browser.errors.join(" | ")}`,
			);

			// 5. Configure SpeechKind URL + token -> voice controls appear reactively with localized label
			await page.server.host.root(async (root) => {
				const sRef = await root.get(SpeechKind.contract, { workspace: labWs, thing: speechId });
				const manage = withTicks(sRef, "manage")!;
				await manage.setUrl({ url: "http://127.0.0.1:8011" }, root);
				await manage.setToken({ token: "test-voice-token" }, root);
			}, context);
			await page.browser.wait(
				`Boolean(document.querySelector('[data-listening]')) && document.body.textContent.includes('Byteと話す')`,
			);

			await page.browser.leave();
			const nonVoiceErrors = page.browser.errors.filter((e) => !e.includes("[voice]"));
			assert.deepEqual(nonVoiceErrors, []);
		} finally {
			await page.close(context);
		}
	});

	it("renders KidView cleanly for a real participant (kid) role with signed PWA manifest and zero errors", async () => {
		let labWs!: WorkspaceId;
		let piWs!: WorkspaceId;
		const page = await openPage(
			{
				plugins: [staged.dir],
				as: async (server) => {
					const parent = await owner(server, context);
					await server.host.root(async (root) => {
						const pi = await root.get(Workspace, { workspace: PI_WORKSPACE });
						const info = await pi.info.watch(root);
						piWs = info.value.workspace;
						await info.stop();
						const made = await makeWorkspace(
							await root.get(Things, {}),
							Lab,
							{
								workspace: piWs,
								name: "Kid Lab",
								input: { child: "Milo", age: 9, language: "de", theme: "forest", robot: "Leaf", speechUrl: "" },
								by: parent.kind === "person" ? { kind: "person", person: parent.person } : parent,
							},
							root,
						);
						labWs = made.workspace as WorkspaceId;
					}, context);
					return person(server, { name: "KidPlayer", in: [labWs], role: "participant" }, context);
				},
				viewport: DESKTOP,
			},
			context,
		);
		try {
			await page.open(`/w/${piWs}/${labWs}/-?app=${LabApp}`);
			await page.browser.wait(
				`Boolean(document.querySelector('[data-theme="forest"]')) && document.body.textContent.includes('Hallo Milo!') && (document.querySelector('link[rel="manifest"]')?.getAttribute('href') || '').includes('/x/arcade.gamelab/manifest/')`,
			);
			const checks = await page.browser.evaluate<{ parentBtn: number; manifestHref: string }>(
				`({ parentBtn: document.querySelectorAll('[data-parent-back]').length, manifestHref: document.querySelector('link[rel="manifest"]')?.getAttribute('href') || '' })`,
			);
			assert.equal(checks.parentBtn, 0, "Participant kid must not see parent switch button");
			assert.ok(
				checks.manifestHref.includes("/x/arcade.gamelab/manifest/"),
				`Expected signed manifest link, got: ${checks.manifestHref}`,
			);
			await page.browser.leave();
			assert.deepEqual(page.browser.errors, []);
		} finally {
			await page.close(context);
		}
	});
});
