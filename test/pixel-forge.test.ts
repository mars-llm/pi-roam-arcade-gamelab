// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Marsmensch <928334+Marsmensch@users.noreply.github.com>
// Tests for built-in zero-sidecar Micro-WASM Pixel Forge:
// - Autotile 9-tile 16x16 & 24x24 strips + deterministic cache hits
// - Animated character strips (16x16 WASM & 24x24)
// - Mode 3 zero-fetch browser runtime executed in an isolated VM with fetch blocked (connect-src 'none')
// - PNG decompression bomb & bounds protection

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import vm from "node:vm";
import { FORGE_PATH } from "../contract.ts";
import {
	buildPixelForgeRuntimeJs,
	decodePngRgba,
	encodeRgbaPng,
	type ForgeCache,
	forgePixelAsset,
	PIXEL_FORGE_PALETTES,
} from "../pixel-forge.ts";

function memoryCache(): ForgeCache & { map: Map<string, Buffer> } {
	const map = new Map<string, Buffer>();
	return {
		map,
		async get(hash) {
			return map.get(hash) ?? null;
		},
		async put(hash, png) {
			map.set(hash, png);
		},
	};
}

describe("pixel-forge.ts (zero-sidecar WASM)", () => {
	it("forges deterministic 9-tile 16x16 and 24x24 autotile strips and serves cache hits", async () => {
		const cache = memoryCache();
		const r1 = await forgePixelAsset(
			{ kind: "autotile", size: 16, material: "moss", palette: "overworld_moss", seed: 42 },
			{ cache },
		);
		assert.equal(r1.cached, false);
		assert.equal(r1.frameCount, 9);
		assert.equal(r1.frameSize, 16);
		assert.equal(r1.width, 144);
		assert.equal(r1.height, 16);
		assert.ok(r1.url.startsWith(`${FORGE_PATH}/pf-`));
		assert.ok(r1.url.endsWith(".png"));

		const png = cache.map.get(r1.hash);
		assert.ok(png !== undefined);
		const decoded = decodePngRgba(png);
		assert.equal(decoded.width, 144);
		assert.equal(decoded.height, 16);

		// Second call hits cache with identical hash
		const r2 = await forgePixelAsset(
			{ kind: "autotile", size: 16, material: "moss", palette: "overworld_moss", seed: 42 },
			{ cache },
		);
		assert.equal(r2.cached, true);
		assert.equal(r2.hash, r1.hash);

		// 24x24 autotile strip
		const r24 = await forgePixelAsset(
			{ kind: "autotile", size: 24, material: "brick", palette: "dungeon_stone", seed: 7 },
			{ cache },
		);
		assert.equal(r24.width, 24 * 9);
		assert.equal(r24.height, 24);
	});

	it("forges animated 16x16 WASM and 24x24 hero strips with idle + walk + jump + attack frames", async () => {
		const cache = memoryCache();
		const s16 = await forgePixelAsset(
			{
				kind: "sprite",
				size: 16,
				archetype: "knight",
				actions: ["walk", "jump", "attack"],
				palette: "royal_knight",
				seed: 101,
			},
			{ cache },
		);
		assert.equal(s16.frameCount, 13);
		assert.equal(s16.width, 13 * 16);
		assert.equal(s16.height, 16);
		assert.equal(s16.frameNames[0], "idle");
		assert.ok(s16.frameNames.includes("attack_2"));

		const s24 = await forgePixelAsset(
			{
				kind: "sprite",
				size: 24,
				archetype: "dragon",
				actions: ["walk", "attack"],
				palette: "lava_fortress",
				seed: 55,
			},
			{ cache },
		);
		assert.equal(s24.frameCount, 9);
		assert.equal(s24.width, 9 * 24);
		assert.equal(s24.height, 24);
	});

	it("executes Mode 3 runtime JS cleanly inside a zero-fetch VM sandbox", async () => {
		const js = buildPixelForgeRuntimeJs();
		assert.ok(!/\bfetch\s*\(/.test(js), "Runtime JS must never call fetch()");

		const sandbox: Record<string, unknown> = {
			Buffer,
			Uint8Array,
			Uint8ClampedArray,
			Float32Array,
			WebAssembly,
			Math,
			Array,
			Object,
			fetch: () => {
				throw new Error("fetch is forbidden under connect-src 'none'");
			},
		};
		sandbox.globalThis = sandbox;
		vm.runInNewContext(js, sandbox);

		const api = sandbox.GameLabPixelForge as {
			ready: () => Promise<{
				autotile: (o?: Record<string, unknown>) => { width: number; height: number; rgba: Uint8ClampedArray };
				animate: (
					idle: Uint8Array,
					o?: Record<string, unknown>,
				) => { width: number; height: number; grids: Uint8Array[] };
			}>;
		};
		assert.ok(api && typeof api.ready === "function");
		const rt = await api.ready();
		const tiles = rt.autotile({ material: "wood", seed: 12, size: 16 });
		assert.equal(tiles.width, 144);
		assert.equal(tiles.height, 16);
		assert.equal(tiles.rgba.length, 144 * 16 * 4);

		const idle = new Uint8Array(256);
		for (let r = 4; r < 12; r++) for (let c = 5; c < 11; c++) idle[r * 16 + c] = 3;
		const anim = rt.animate(idle, { actions: ["walk"], palette: "hero_orange" });
		assert.equal(anim.grids.length, 5);
		assert.equal(anim.width, 80);
		assert.equal(anim.height, 16);

		// Invalid idle buffer length must fail loudly with RangeError instead of silently corrupting WASM memory
		assert.throws(
			() => rt.animate(new Uint8Array(10)),
			(err: unknown) => typeof err === "object" && err !== null && (err as { name?: string }).name === "RangeError",
		);
	});

	it("round-trips PNG encode/decode and rejects invalid or oversized PNG headers", () => {
		const rgba = new Uint8Array(4 * 4 * 4).fill(200);
		const png = encodeRgbaPng(4, 4, rgba);
		const dec = decodePngRgba(png);
		assert.equal(dec.width, 4);
		assert.equal(dec.height, 4);
		assert.equal(dec.rgba[0], 200);

		// Invalid PNG signature
		assert.throws(() => decodePngRgba(Buffer.from("not a png")), /PNG/i);

		// Spoofed 5000x5000 IHDR dimensions must be rejected before inflate
		const spoofed = Buffer.from(png);
		spoofed.writeUInt32BE(5000, 16);
		spoofed.writeUInt32BE(5000, 20);
		assert.throws(() => decodePngRgba(spoofed), /unsupported PNG|dimensions|limit|1024/i);

		// Interlaced PNGs (interlaceMethod=1) must be rejected cleanly
		const interlaced = Buffer.from(png);
		interlaced[28] = 1;
		assert.throws(() => decodePngRgba(interlaced), /interlaced PNG/i);

		// Indexed PNG (colorType=3) without PLTE chunk must be rejected cleanly
		const noPlte = Buffer.from(png);
		noPlte[25] = 3;
		assert.throws(() => decodePngRgba(noPlte), /PLTE/i);

		assert.ok(Object.keys(PIXEL_FORGE_PALETTES).length >= 5);
	});

	it("quantizes an external RGBA PNG into an animated 16x16 strip (Mode 2) without cache-key collisions", async () => {
		const cache = memoryCache();
		const rgba = new Uint8Array(16 * 16 * 4);
		for (let y = 3; y < 14; y++) {
			for (let x = 4; x < 12; x++) {
				const o = (y * 16 + x) * 4;
				rgba[o] = 240;
				rgba[o + 1] = 100;
				rgba[o + 2] = 40;
				rgba[o + 3] = 255;
			}
		}
		const srcPng = encodeRgbaPng(16, 16, rgba);
		const resSource = await forgePixelAsset(
			{ kind: "quantize", size: 16, sourcePath: "packs/custom/hero.png", actions: ["walk"] },
			{ cache, readSourcePng: async (p) => (p === "packs/custom/hero.png" ? srcPng : null) },
		);
		assert.equal(resSource.cached, false);
		assert.equal(resSource.frameCount, 5);
		assert.equal(resSource.width, 80);
		assert.equal(resSource.height, 16);

		// Specifying explicit palette "hero_orange" must NOT collide with omitted palette (source colors)
		const resPalette = await forgePixelAsset(
			{ kind: "quantize", size: 16, sourcePath: "packs/custom/hero.png", palette: "hero_orange", actions: ["walk"] },
			{ cache, readSourcePng: async (p) => (p === "packs/custom/hero.png" ? srcPng : null) },
		);
		assert.equal(resPalette.cached, false);
		assert.notEqual(resPalette.hash, resSource.hash);
	});
});
