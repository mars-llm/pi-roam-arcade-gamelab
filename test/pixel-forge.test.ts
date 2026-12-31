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
			ArrayBuffer,
			Uint8Array,
			Uint8ClampedArray,
			Float32Array,
			WebAssembly,
			Math,
			Array,
			Object,
			Number,
			RegExp,
			fetch: () => {
				throw new Error("fetch is forbidden under connect-src 'none'");
			},
		};
		sandbox.globalThis = sandbox;
		vm.runInNewContext(js, sandbox);

		const api = sandbox.GameLabPixelForge as {
			palettes: Record<string, number[][]>;
			animatePixelWarp: (idle: Uint8Array, sz: number, act: string, ph: number) => Uint8Array;
			ready: () => Promise<{
				palettes: Record<string, number[][]>;
				autotile: (o?: Record<string, unknown>) => { width: number; height: number; rgba: Uint8ClampedArray };
				animate: (
					idle: unknown,
					o?: Record<string, unknown>,
				) => { width: number; height: number; grids: Uint8Array[]; rgba: Uint8ClampedArray };
			}>;
		};
		assert.ok(api && typeof api.ready === "function");
		assert.equal(Object.isFrozen(api.palettes), true, "Mode 3 palettes map must be frozen");
		assert.equal(Object.isFrozen(api.palettes.hero_orange), true, "Mode 3 palette entries must be frozen");
		assert.equal(Object.isFrozen(api.palettes.hero_orange?.[3]), true, "Mode 3 RGBA tuples must be frozen");

		const rt = await api.ready();
		const tiles = rt.autotile({ material: "wood", seed: 12, size: 16 });
		assert.equal(tiles.width, 144);
		assert.equal(tiles.height, 16);
		assert.equal(tiles.rgba.length, 144 * 16 * 4);

		// Prototype keys on palette/material must fall back safely (never invisible/crash)
		const protoTiles = rt.autotile({ material: "toString", palette: "constructor", seed: 12, size: 16 });
		assert.ok(protoTiles.rgba.some((v, idx) => idx % 4 === 3 && v > 0));

		// Hex-string custom palettes must parse to visible RGBA colors
		const hexTiles = rt.autotile({
			material: "moss",
			palette: ["#111111", "#aa2200", "#ff5500", "#ffbb44", "#226644", "#44bb77", "#ffff88"],
			seed: 12,
			size: 16,
		});
		assert.ok(hexTiles.rgba.some((v, idx) => idx % 4 === 0 && v === 0xff));

		const idle = new Uint8Array(256);
		for (let r = 4; r < 12; r++) for (let c = 5; c < 11; c++) idle[r * 16 + c] = 3;
		const anim = rt.animate(idle, { actions: ["walk"], palette: "hero_orange" });
		assert.equal(anim.grids.length, 5);
		assert.equal(anim.width, 80);
		assert.equal(anim.height, 16);

		// Out-of-range phase in animatePixelWarp must mask ph & 3 cleanly
		const warpedHigh = api.animatePixelWarp(idle, 16, "walk", 99);
		const warpedNeg = api.animatePixelWarp(idle, 16, "walk", -1);
		assert.ok(warpedHigh.some((v) => v > 0));
		assert.ok(warpedNeg.some((v) => v > 0));

		// Actions list must be capped at <= 16 and strip prototype/unknown keys
		const manyActs = Array.from({ length: 30 }, () => "walk");
		const capped = rt.animate(idle, { actions: ["toString", ...manyActs], palette: "toString" });
		assert.equal(capped.grids.length, 1 + 16 * 4);

		// String of length 256 or invalid idle buffer must throw RangeError
		assert.throws(
			() => rt.animate("x".repeat(256)),
			(err: unknown) => typeof err === "object" && err !== null && (err as { name?: string }).name === "RangeError",
		);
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

		// encodeRgbaPng must enforce integer & upper-dimension bounds
		assert.throws(() => encodeRgbaPng(1.5, 4, new Uint8Array(64)), RangeError);
		assert.throws(() => encodeRgbaPng(2048, 4, new Uint8Array(2048 * 4 * 4)), RangeError);

		assert.ok(Object.keys(PIXEL_FORGE_PALETTES).length >= 5);
	});

	it("compares raw 16-bit tRNS color keys without low-byte masking in decodePngRgba", async () => {
		const { deflateSync } = await import("node:zlib");
		const crcTable = new Uint32Array(256);
		for (let n = 0; n < 256; n++) {
			let c = n;
			for (let k = 0; k < 8; k++) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
			crcTable[n] = c >>> 0;
		}
		const chunk = (type: string, data: Buffer) => {
			const out = Buffer.alloc(12 + data.length);
			out.writeUInt32BE(data.length, 0);
			out.write(type, 4, 4, "ascii");
			data.copy(out, 8);
			let c = 0xffffffff;
			for (let i = 4; i < 8 + data.length; i++) c = (crcTable[(c ^ out[i]!) & 0xff] ?? 0) ^ (c >>> 8);
			out.writeUInt32BE((c ^ 0xffffffff) >>> 0, 8 + data.length);
			return out;
		};
		const makeRgbPngWithTrns = (trnsVals: [number, number, number]) => {
			const ihdr = Buffer.alloc(13);
			ihdr.writeUInt32BE(1, 0);
			ihdr.writeUInt32BE(1, 4);
			ihdr[8] = 8;
			ihdr[9] = 2; // RGB
			const trns = Buffer.alloc(6);
			trns.writeUInt16BE(trnsVals[0], 0);
			trns.writeUInt16BE(trnsVals[1], 2);
			trns.writeUInt16BE(trnsVals[2], 4);
			const idat = deflateSync(Buffer.from([0, 5, 6, 7]));
			return Buffer.concat([
				Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
				chunk("IHDR", ihdr),
				chunk("tRNS", trns),
				chunk("IDAT", idat),
				chunk("IEND", Buffer.alloc(0)),
			]);
		};
		// High byte non-zero (0x0105) must NOT match 8-bit sample 5
		const opaque = decodePngRgba(makeRgbPngWithTrns([0x0105, 0x0006, 0x0007]));
		assert.equal(opaque.rgba[3], 255);
		// Exact 16-bit match (0x0005, 0x0006, 0x0007) marks pixel transparent
		const transparent = decodePngRgba(makeRgbPngWithTrns([5, 6, 7]));
		assert.equal(transparent.rgba[3], 0);
	});

	it("accepts /assets/packs/... sourcePath in Mode 2 and rejects traversal or missing slash", async () => {
		const cache = memoryCache();
		const rgba = new Uint8Array(16 * 16 * 4);
		for (let i = 0; i < rgba.length; i += 4) {
			rgba[i] = 80;
			rgba[i + 1] = 200;
			rgba[i + 2] = 120;
			rgba[i + 3] = 255;
		}
		const srcPng = encodeRgbaPng(16, 16, rgba);
		const res = await forgePixelAsset(
			{ kind: "quantize", size: 16, sourcePath: "/assets/packs/hero/idle.png", actions: ["walk"] },
			{ cache, readSourcePng: async (p) => (p === "assets/packs/hero/idle.png" ? srcPng : null) },
		);
		assert.equal(res.frameCount, 5);

		await assert.rejects(
			() =>
				forgePixelAsset(
					{ kind: "quantize", size: 16, sourcePath: "packs_evil.png", actions: ["walk"] },
					{ cache, readSourcePng: async () => srcPng },
				),
			/valid local PNG path/i,
		);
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
