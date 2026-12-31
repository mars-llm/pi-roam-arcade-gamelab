// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Marsmensch <928334+Marsmensch@users.noreply.github.com>
// Zero-dependency Micro-WASM SIMD128 Pixel-Art Asset Workhorse for Arcade GameLab (`arcade.gamelab`).
//
// Works 100% out of the box with ZERO external sidecars (0 npm deps, 118.7 KB WASM + QAT-INT4 weights,
// 256 KB fixed linear RAM, < 1 ms per forged strip). Forged PNGs are cached deterministically in
// `ArcadeStore` (bounded SQLite FIFO cache preserving saved-game refs) and served directly by the plugin's HTTP routes:
//   - GET <FORGE_PATH>/pf-<hash>.png
//   - GET <FORGE_PATH>/pixel-forge.min.js  (Mode 3 zero-fetch browser runtime, CSP connect-src 'none' safe)

import { createHash } from "node:crypto";
import { deflateSync, inflateSync } from "node:zlib";
import { FORGE_PATH } from "./contract.ts";
import { AN_B64, AT_B64, WASM_B64 } from "./pixel-forge-data.ts";

const MAX_PNG_DIM = 1024;
const MAX_PNG_INFLATE_BYTES = 16 * 1024 * 1024;
const FORGE_ALGO_REV = "2";
const MIN_AT_BYTES = 51024;
const MIN_AN_BYTES = 58832;
const FORGE_SOURCE_PATH_RE = new RegExp(
	`^(?:(?:assets\\/)?(?:packs|gen)\\/|(?:${FORGE_PATH.replace(/^\/+/, "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\/)?pf-)[A-Za-z0-9._/@ -]+\\.png$`,
	"i",
);

type RgbaTuple = readonly [number, number, number, number];
type RolePalette = readonly [
	RgbaTuple, // 0: transparent
	RgbaTuple, // 1: outline / deep crevice
	RgbaTuple, // 2: primary shadow
	RgbaTuple, // 3: primary midtone
	RgbaTuple, // 4: primary highlight
	RgbaTuple, // 5: secondary dark
	RgbaTuple, // 6: secondary light
	RgbaTuple, // 7: accent / eyes / glow
];

type ForgeKind = "autotile" | "sprite" | "quantize";
type ForgeMaterial = "brick" | "stone" | "moss" | "wood" | "metal" | "basalt";
type ForgeArchetype = "hero" | "knight" | "slime" | "robot" | "wizard" | "ghost" | "dragon" | "alien" | "dino" | "boss";
type ForgeAction = "walk" | "jump" | "attack";

export type ForgeRequest = {
	readonly kind: ForgeKind;
	readonly size?: number;
	readonly material?: ForgeMaterial;
	readonly archetype?: ForgeArchetype;
	readonly actions?: readonly ForgeAction[];
	readonly palette?: string;
	readonly customColors?: readonly string[];
	readonly seed?: number;
	readonly sourcePath?: string;
};

export type ForgeResult = {
	readonly hash: string;
	readonly relPath: string;
	readonly url: string;
	readonly width: number;
	readonly height: number;
	readonly frameSize: number;
	readonly frameCount: number;
	readonly layoutTag: string;
	readonly frameNames: string[];
	readonly cached: boolean;
	readonly inferMs: number;
};

export type ForgeCache = {
	readonly get: (hash: string) => Promise<Buffer | null>;
	readonly put: (hash: string, png: Buffer) => Promise<void>;
};

const MATERIAL_INDEX: Readonly<Record<ForgeMaterial, number>> = {
	brick: 0,
	stone: 1,
	moss: 2,
	wood: 3,
	metal: 4,
	basalt: 5,
};

const ACTION_INDEX: Readonly<Record<ForgeAction, number>> = {
	walk: 0,
	jump: 1,
	attack: 2,
};

const NINE_MASKS: ReadonlyArray<readonly [number, number, number, number]> = [
	[1, 0, 1, 0],
	[1, 0, 0, 0],
	[1, 0, 0, 1],
	[0, 0, 1, 0],
	[0, 0, 0, 0],
	[0, 0, 0, 1],
	[0, 1, 1, 0],
	[0, 1, 0, 0],
	[0, 1, 0, 1],
];

const NINE_NAMES = ["tl", "t", "tr", "l", "c", "r", "bl", "b", "br"] as const;

// Fixed 16-byte aligned memory map inside ONE 256 KB (4 pages) WebAssembly.Memory
const OFF_AT_W = 0; // ~50 KB autotile_q4.bin
const OFF_AN_W = 53248; // ~58 KB animator_q4.bin
const OFF_INP = 118784; // float32[32] (128 B)
const OFF_IDLE = 118912; // uint8[256] (256 B)
const OFF_SCR = 119296; // uint8[32768] (32 KB scratch)
const OFF_OUT = 152064; // uint8[256] (256 B output)

export const PIXEL_FORGE_PALETTES: Readonly<Record<string, RolePalette>> = {
	overworld_moss: [
		[0, 0, 0, 0],
		[24, 20, 28, 255],
		[114, 62, 34, 255],
		[168, 96, 48, 255],
		[216, 146, 86, 255],
		[34, 118, 42, 255],
		[96, 198, 66, 255],
		[248, 216, 80, 255],
	],
	dungeon_stone: [
		[0, 0, 0, 0],
		[16, 18, 28, 255],
		[56, 66, 88, 255],
		[98, 112, 142, 255],
		[154, 170, 200, 255],
		[44, 88, 108, 255],
		[88, 154, 176, 255],
		[112, 240, 224, 255],
	],
	lava_fortress: [
		[0, 0, 0, 0],
		[22, 12, 16, 255],
		[78, 36, 42, 255],
		[124, 58, 54, 255],
		[172, 92, 74, 255],
		[184, 56, 18, 255],
		[248, 134, 26, 255],
		[255, 232, 96, 255],
	],
	glacier_crystal: [
		[0, 0, 0, 0],
		[18, 28, 52, 255],
		[68, 112, 168, 255],
		[124, 180, 228, 255],
		[206, 236, 252, 255],
		[76, 92, 186, 255],
		[158, 176, 248, 255],
		[255, 255, 255, 255],
	],
	hero_orange: [
		[0, 0, 0, 0],
		[20, 18, 26, 255],
		[176, 68, 12, 255],
		[246, 118, 22, 255],
		[255, 196, 98, 255],
		[36, 94, 72, 255],
		[78, 188, 122, 255],
		[255, 240, 120, 255],
	],
	royal_knight: [
		[0, 0, 0, 0],
		[18, 22, 36, 255],
		[62, 86, 134, 255],
		[114, 152, 206, 255],
		[192, 222, 255, 255],
		[146, 46, 56, 255],
		[224, 92, 92, 255],
		[255, 222, 86, 255],
	],
	slime_forest: [
		[0, 0, 0, 0],
		[14, 34, 24, 255],
		[28, 124, 62, 255],
		[68, 196, 96, 255],
		[166, 248, 160, 255],
		[114, 58, 148, 255],
		[196, 118, 232, 255],
		[255, 255, 255, 255],
	],
	neon_cyber: [
		[0, 0, 0, 0],
		[14, 14, 28, 255],
		[44, 36, 118, 255],
		[84, 72, 204, 255],
		[142, 164, 255, 255],
		[176, 32, 138, 255],
		[255, 86, 198, 255],
		[92, 250, 255, 255],
	],
	shadow_boss: [
		[0, 0, 0, 0],
		[18, 10, 22, 255],
		[76, 22, 54, 255],
		[138, 36, 78, 255],
		[214, 88, 118, 255],
		[52, 34, 92, 255],
		[124, 84, 198, 255],
		[255, 214, 64, 255],
	],
	candy_sky: [
		[0, 0, 0, 0],
		[38, 22, 48, 255],
		[198, 72, 126, 255],
		[248, 126, 174, 255],
		[255, 202, 226, 255],
		[62, 152, 196, 255],
		[126, 222, 248, 255],
		[255, 242, 118, 255],
	],
};

const FORGE_CACHE_VERSION = createHash("sha256")
	.update(FORGE_ALGO_REV)
	.update(WASM_B64)
	.update(AT_B64)
	.update(AN_B64)
	.update(JSON.stringify(PIXEL_FORGE_PALETTES))
	.digest("hex")
	.slice(0, 10);

interface ForgeWasmExports {
	infer_autotile(inpPtr: number, wPtr: number, scratchPtr: number, outPtr: number): void;
	infer_anim_frame(
		idlePtr: number,
		actionId: number,
		phaseId: number,
		wPtr: number,
		scratchPtr: number,
		outPtr: number,
	): void;
}

type WasmRuntime = {
	readonly exports: ForgeWasmExports;
	readonly u8: Uint8Array;
	readonly f32: Float32Array;
};

let runtimePromise: Promise<WasmRuntime> | null = null;

function getWasmRuntime(): Promise<WasmRuntime> {
	if (runtimePromise === null) {
		runtimePromise = (async () => {
			const wasmBytes = Buffer.from(WASM_B64, "base64");
			const atBytes = Buffer.from(AT_B64, "base64");
			const anBytes = Buffer.from(AN_B64, "base64");
			if (
				wasmBytes.byteLength < 8 ||
				wasmBytes[0] !== 0x00 ||
				wasmBytes[1] !== 0x61 ||
				wasmBytes[2] !== 0x73 ||
				wasmBytes[3] !== 0x6d
			) {
				throw new Error("pixel-forge: invalid WASM binary header");
			}
			if (
				atBytes.subarray(0, 4).toString("ascii") !== "AT40" ||
				atBytes.byteLength < MIN_AT_BYTES ||
				atBytes.byteLength > OFF_AN_W - OFF_AT_W
			) {
				throw new Error(`pixel-forge: invalid AT40 weight payload (${atBytes.byteLength} bytes)`);
			}
			if (
				anBytes.subarray(0, 4).toString("ascii") !== "AN40" ||
				anBytes.byteLength < MIN_AN_BYTES ||
				anBytes.byteLength > OFF_INP - OFF_AN_W
			) {
				throw new Error(`pixel-forge: invalid AN40 weight payload (${anBytes.byteLength} bytes)`);
			}
			const memory = new WebAssembly.Memory({ initial: 4, maximum: 4 });
			const table = new WebAssembly.Table({ initial: 0, element: "anyfunc" });
			const sp = new WebAssembly.Global({ value: "i32", mutable: true }, 262144);
			const { instance } = await WebAssembly.instantiate(wasmBytes, {
				env: { __linear_memory: memory, __indirect_function_table: table, __stack_pointer: sp },
			});
			const activeMemory = (instance.exports.memory as WebAssembly.Memory | undefined) ?? memory;
			const u8 = new Uint8Array(activeMemory.buffer);
			const f32 = new Float32Array(activeMemory.buffer);
			u8.set(atBytes, OFF_AT_W);
			u8.set(anBytes, OFF_AN_W);
			return { exports: instance.exports as unknown as ForgeWasmExports, u8, f32 };
		})().catch((err) => {
			runtimePromise = null;
			throw err;
		});
	}
	return runtimePromise;
}

function mulberry32(seed: number): () => number {
	let s = seed | 0;
	return () => {
		s = (s + 0x6d2b79f5) | 0;
		let t = Math.imul(s ^ (s >>> 15), 1 | s);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

function sampleGaussian16(seed: number): Float32Array {
	const rand = mulberry32(seed);
	const z = new Float32Array(16);
	for (let i = 0; i < 16; i++) {
		let u = 0;
		let v = 0;
		while (u === 0) u = rand();
		while (v === 0) v = rand();
		z[i] = Math.max(-1.2, Math.min(1.2, Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v) * 0.9));
	}
	return z;
}

function parseHexRgba(hex: string): RgbaTuple | null {
	const clean = hex.trim().replace(/^#/, "");
	if (!/^[0-9a-fA-F]{6}$/.test(clean)) return null;
	return [
		Number.parseInt(clean.slice(0, 2), 16),
		Number.parseInt(clean.slice(2, 4), 16),
		Number.parseInt(clean.slice(4, 6), 16),
		255,
	];
}

function resolvePalette(name?: string, customColors?: readonly string[]): RolePalette {
	const base =
		name && Object.hasOwn(PIXEL_FORGE_PALETTES, name)
			? PIXEL_FORGE_PALETTES[name]!
			: PIXEL_FORGE_PALETTES.hero_orange!;
	if (!customColors || customColors.length === 0) return base;
	const out: RgbaTuple[] = [...base];
	for (let i = 0; i < Math.min(7, customColors.length); i++) {
		const parsed = parseHexRgba(customColors[i] ?? "");
		if (parsed !== null) out[i + 1] = parsed;
	}
	return out as unknown as RolePalette;
}

/** Deterministic sprite guardrail for any square grid (16x16 or 24x24): removes orphan specks, adds 1-px outline, locks baseline. */
function applySpriteGuardrails(grid: Uint8Array, sz: number, action: ForgeAction, phase: number): Uint8Array {
	const out = grid.slice();
	for (let r = 0; r < sz; r++) {
		for (let c = 0; c < sz; c++) {
			const v = out[r * sz + c] ?? 0;
			if (v === 0 || (action === "attack" && v === 7)) continue;
			const hasNbr =
				(r > 0 && (out[(r - 1) * sz + c] ?? 0) > 0) ||
				(r < sz - 1 && (out[(r + 1) * sz + c] ?? 0) > 0) ||
				(c > 0 && (out[r * sz + c - 1] ?? 0) > 0) ||
				(c < sz - 1 && (out[r * sz + c + 1] ?? 0) > 0);
			if (!hasNbr) out[r * sz + c] = 0;
		}
	}
	const outlined = addOutline(out, sz);
	if ((action === "walk" && (phase === 0 || phase === 2)) || (action === "attack" && phase !== 2)) {
		let bot = -1;
		for (let r = sz - 1; r >= 0; r--) {
			for (let c = 0; c < sz; c++) {
				if ((outlined[r * sz + c] ?? 0) > 0) {
					bot = r;
					break;
				}
			}
			if (bot >= 0) break;
		}
		if (bot >= sz - 4 && bot < sz - 1) {
			const shift = sz - 1 - bot;
			const aligned = new Uint8Array(sz * sz);
			aligned.set(outlined.subarray(0, (sz - shift) * sz), shift * sz);
			return aligned;
		}
	}
	return outlined;
}

/** Deterministic 3x3 autotile guardrail: crisp outer edges, orphan removal, and periodic center-tile wrap. */
function applyAutotileGuardrails(tiles: readonly Uint8Array[], sz: number): Uint8Array[] {
	const out = tiles.map((t) => t.slice());
	for (let k = 0; k < 9; k++) {
		const g = out[k];
		const mk = NINE_MASKS[k];
		if (!g || !mk) continue;
		const [tExp, bExp, lExp, rExp] = mk;
		for (let r = 1; r < sz - 1; r++) {
			for (let c = 1; c < sz - 1; c++) {
				const n = g[(r - 1) * sz + c] ?? 0;
				const cur = g[r * sz + c] ?? 0;
				if (
					n === (g[(r + 1) * sz + c] ?? 0) &&
					n === (g[r * sz + c - 1] ?? 0) &&
					n === (g[r * sz + c + 1] ?? 0) &&
					cur !== n &&
					cur !== 7
				) {
					g[r * sz + c] = n;
				}
			}
		}
		if (tExp) for (let c = 1; c < sz - 1; c++) g[c] = 1;
		if (bExp) for (let c = 1; c < sz - 1; c++) g[(sz - 1) * sz + c] = 1;
		if (lExp) for (let r = 1; r < sz - 1; r++) g[r * sz] = 1;
		if (rExp) for (let r = 1; r < sz - 1; r++) g[r * sz + (sz - 1)] = 1;
		if (!tExp && !bExp && !lExp && !rExp) {
			for (let i = 0; i < sz * sz; i++) if (g[i] === 0) g[i] = 3;
			for (let r = 0; r < sz; r++) g[r * sz + (sz - 1)] = g[r * sz] ?? 3;
			for (let c = 0; c < sz; c++) g[(sz - 1) * sz + c] = g[c] ?? 3;
		}
	}
	return out;
}

/** Crisp integer nearest-neighbor resize from 16x16 autotile to 24x24 (zero AA blur, preserves periodic edges). */
function scaleTile16To24(src16: Uint8Array): Uint8Array {
	const dst = new Uint8Array(24 * 24);
	for (let r = 0; r < 24; r++) {
		const sr = Math.min(15, Math.floor((r * 16) / 24));
		for (let c = 0; c < 24; c++) {
			const sc = Math.min(15, Math.floor((c * 16) / 24));
			dst[r * 24 + c] = src16[sr * 16 + sc] ?? 0;
		}
	}
	return dst;
}

function addOutline(grid: Uint8Array, sz: number): Uint8Array {
	const out = grid.slice();
	for (let r = 0; r < sz; r++) {
		for (let c = 0; c < sz; c++) {
			if ((out[r * sz + c] ?? 0) !== 0) continue;
			if (
				(r > 0 && (grid[(r - 1) * sz + c] ?? 0) > 1) ||
				(r < sz - 1 && (grid[(r + 1) * sz + c] ?? 0) > 1) ||
				(c > 0 && (grid[r * sz + c - 1] ?? 0) > 1) ||
				(c < sz - 1 && (grid[r * sz + c + 1] ?? 0) > 1)
			) {
				out[r * sz + c] = 1;
			}
		}
	}
	return out;
}

/**
 * Generates an original 8-role idle anchor silhouette matching the exact distribution trained into
 * `animator_q4.bin` (16x16) or native high-detail 24x24 hero/boss geometry.
 */
function synthesizeIdleAnchor(archetype: ForgeArchetype, size: 16 | 24, seed: number): Uint8Array {
	const rand = mulberry32(seed);
	const pick = <T>(arr: readonly T[]): T => arr[Math.floor(rand() * arr.length)] as T;
	const g = new Uint8Array(size * size);
	const setPx = (r: number, c: number, role: number) => {
		if (r >= 1 && r < size - 1 && c >= 1 && c < size - 1) g[r * size + c] = role;
	};
	const fillRect = (r0: number, r1: number, c0: number, c1: number, role: number) => {
		for (let r = r0; r <= r1; r++) for (let c = c0; c <= c1; c++) setPx(r, c, role);
	};

	const s = size === 24 ? 1.5 : 1.0;
	const sc = (v: number) => Math.round(v * s);
	const cx = size === 24 ? 11 : 7;
	const footRow = size - 2;

	if (archetype === "slime" || archetype === "ghost") {
		const bw = sc(pick([7, 8, 9]));
		const bh = sc(pick([6, 7, 8]));
		const top = Math.max(2, footRow - bh);
		const x0 = Math.max(2, cx - (bw >> 1));
		const x1 = Math.min(size - 3, x0 + bw);
		for (let r = top; r <= footRow; r++) {
			const inset = r === top ? 2 : r === top + 1 ? 1 : 0;
			for (let c = x0 + inset; c <= x1 - inset; c++) {
				if (archetype === "ghost" && r === footRow && (c - x0) % 2 === 1) continue;
				const role = r <= top + 1 && c <= x0 + sc(2) ? 4 : r >= footRow - 1 ? 2 : 3;
				setPx(r, c, role);
			}
		}
		const er = Math.min(footRow - 2, top + sc(2));
		setPx(er, x1 - sc(2), 7);
		setPx(er, x1 - sc(4), 7);
		if (size === 24) {
			setPx(er + 1, x1 - sc(2), 7);
			setPx(er + 1, x1 - sc(4), 7);
		}
		if (rand() < 0.45 && top >= 3) fillRect(top - 1, top - 1, cx - 1, cx + 1, 6);
		return addOutline(g, size);
	}

	if (archetype === "dragon" || archetype === "dino") {
		const bodyW = sc(6);
		const bodyH = sc(4);
		const bodyTop = footRow - sc(2) - bodyH;
		const x0 = cx - (bodyW >> 1);
		const x1 = x0 + bodyW;
		// Tail behind
		fillRect(footRow - sc(3), footRow - sc(2), Math.max(2, x0 - sc(3)), x0, 5);
		setPx(footRow - sc(4), Math.max(2, x0 - sc(3)), 6);
		// Wings for dragon
		if (archetype === "dragon") {
			fillRect(bodyTop - sc(2), bodyTop + 1, Math.max(2, x0 - sc(2)), cx, 6);
			fillRect(bodyTop - sc(1), bodyTop, Math.max(2, x0 - sc(2)), cx - 1, 5);
		}
		// Legs & belly
		fillRect(footRow - sc(2), footRow, x0 + 1, x0 + sc(1), 2);
		fillRect(footRow - sc(2), footRow, x1 - sc(1), x1, 3);
		for (let r = bodyTop; r <= footRow - sc(2); r++) {
			for (let c = x0; c <= x1; c++) {
				setPx(r, c, r === bodyTop ? 4 : r >= footRow - sc(3) ? 2 : 3);
			}
		}
		// Snouted head facing right
		const headTop = Math.max(2, bodyTop - sc(3));
		fillRect(headTop, bodyTop, cx, Math.min(size - 2, x1 + sc(2)), 3);
		fillRect(headTop, headTop, cx, Math.min(size - 2, x1 + sc(1)), 4);
		setPx(headTop + 1, Math.min(size - 3, x1 + 1), 7);
		setPx(headTop - 1, cx + 1, 6);
		return addOutline(g, size);
	}

	// Bipedal archetypes: hero, knight, robot, wizard, alien, boss
	const isBoss = archetype === "boss";
	const headW = sc(isBoss ? 6 : pick([4, 5, 6]));
	const headH = sc(isBoss ? 5 : pick([4, 5]));
	const torsoW = sc(isBoss ? 7 : pick([4, 5, 6]));
	const torsoH = sc(isBoss ? 5 : pick([3, 4]));
	const legH = archetype === "wizard" ? sc(1) : sc(2);
	const torsoBot = footRow - legH;
	const torsoTop = Math.max(sc(4), torsoBot - torsoH + 1);
	const headBot = torsoTop - 1;
	const headTop = Math.max(2, headBot - headH + 1);

	// Cape / mantle
	if (archetype === "wizard" || archetype === "knight" || isBoss || rand() < 0.45) {
		const capeX = Math.max(1, cx - (torsoW >> 1) - sc(2));
		fillRect(torsoTop, Math.min(footRow, torsoBot + 1), capeX, capeX + sc(1), 5);
		fillRect(torsoTop, torsoTop + 1, capeX, capeX + sc(1), 6);
	}

	// Legs / robe
	const lxBack = Math.max(2, cx - sc(1));
	const lxFront = Math.min(size - 3, cx + sc(1));
	if (archetype === "wizard") {
		const rx0 = Math.max(2, cx - (torsoW >> 1) - 1);
		const rx1 = Math.min(size - 3, rx0 + torsoW + 1);
		fillRect(torsoBot, footRow - 1, rx0, rx1, 2);
		setPx(footRow, lxBack, 5);
		setPx(footRow, lxFront, 5);
	} else {
		for (let r = torsoBot + 1; r <= footRow; r++) {
			setPx(r, lxBack, r < footRow ? 2 : 5);
			setPx(r, lxFront, r < footRow ? 3 : 6);
			if (size === 24) {
				setPx(r, lxBack - 1, r < footRow ? 2 : 5);
				setPx(r, lxFront + 1, r < footRow ? 3 : 6);
			}
		}
	}

	// Torso
	const tx0 = Math.max(2, cx - (torsoW >> 1));
	const tx1 = Math.min(size - 3, tx0 + torsoW - 1);
	for (let r = torsoTop; r <= torsoBot; r++) {
		for (let c = tx0; c <= tx1; c++) {
			setPx(r, c, r === torsoTop && c <= cx ? 4 : r === torsoBot ? 2 : 3);
		}
	}
	if (torsoBot > torsoTop) {
		fillRect(torsoBot - 1, torsoBot - 1, tx0, tx1, 5);
		setPx(torsoBot - 1, Math.min(tx1, cx + 1), 7);
	}
	// Shoulder pauldrons for boss / knight on 24x24
	if ((isBoss || archetype === "knight") && size === 24) {
		fillRect(torsoTop, torsoTop + 1, Math.max(1, tx0 - 2), tx0, 6);
		fillRect(torsoTop, torsoTop + 1, tx1, Math.min(size - 2, tx1 + 2), 6);
	}

	// Head + eyes
	const hx0 = Math.max(2, cx - (headW >> 1));
	const hx1 = Math.min(size - 3, hx0 + headW - 1);
	for (let r = headTop; r <= headBot; r++) {
		for (let c = hx0; c <= hx1; c++) {
			setPx(r, c, r === headTop ? 4 : r === headBot ? 2 : 3);
		}
	}
	const eyeR = Math.min(headBot, headTop + sc(pick([1, 2])));
	if (archetype === "knight" || archetype === "robot" || isBoss) {
		for (let c = Math.max(hx0, hx1 - sc(2)); c <= hx1; c++) setPx(eyeR, c, 7);
	} else {
		setPx(eyeR, hx1, 7);
		if (headW >= 5) setPx(eyeR, hx1 - sc(2), 7);
	}

	// Headgear
	if (archetype === "wizard") {
		fillRect(headTop, headTop, Math.max(1, hx0 - 1), Math.min(size - 2, hx1 + 1), 5);
		fillRect(Math.max(1, headTop - sc(1)), headTop - 1, cx - 1, cx + 1, 6);
		setPx(Math.max(1, headTop - sc(2)), cx, 7);
	} else if (archetype === "boss" || archetype === "alien") {
		setPx(Math.max(1, headTop - 1), hx0, 6);
		setPx(Math.max(1, headTop - 1), hx1, 6);
		setPx(Math.max(1, headTop - 2), hx0 - 1, 7);
		setPx(Math.max(1, headTop - 2), hx1 + 1, 7);
	} else if (archetype === "robot") {
		setPx(Math.max(1, headTop - 1), cx, 6);
		setPx(Math.max(1, headTop - 2), cx, 7);
	} else {
		// Hero cap / Knight plume
		fillRect(headTop, headTop, hx0, Math.min(size - 2, hx1 + 1), 6);
		if (headTop > 1) fillRect(headTop - 1, headTop - 1, hx0, hx1, 5);
	}

	return addOutline(g, size);
}

/** Zero-hallucination integer pixel-warp animator for arbitrary OOD sprites & 24x24 heroes/bosses (100% face lock). */
function animatePixelWarp(idle: Uint8Array, sz: number, action: ForgeAction, phase: number): Uint8Array {
	let yTop = sz;
	let yBot = -1;
	let xSum = 0;
	let xCnt = 0;
	let xRight = 0;
	for (let r = 0; r < sz; r++) {
		for (let c = 0; c < sz; c++) {
			if ((idle[r * sz + c] ?? 0) > 1) {
				if (r < yTop) yTop = r;
				if (r > yBot) yBot = r;
				if (c > xRight) xRight = c;
				xSum += c;
				xCnt++;
			}
		}
	}
	if (xCnt === 0) return idle.slice();
	const xMid = Math.round(xSum / xCnt);
	const legSplit = Math.max(yTop + 2, yBot - Math.max(1, (yBot - yTop) >> 2));
	const step = sz === 24 ? 2 : 1;

	let bobY = 0;
	let legL = 0;
	let legR = 0;
	let leanX = 0;
	if (action === "walk") {
		bobY = phase === 1 || phase === 3 ? -1 : 0;
		legL = ([-step, 0, step, 0] as const)[phase] ?? 0;
		legR = ([step, 0, -step, 0] as const)[phase] ?? 0;
	} else if (action === "jump") {
		bobY = ([1, -step - 1, -step - 2, -1] as const)[phase] ?? 0;
		legL = ([0, -1, -1, 0] as const)[phase] ?? 0;
		legR = ([0, 1, 1, 0] as const)[phase] ?? 0;
	} else {
		bobY = ([0, 0, -1, 0] as const)[phase] ?? 0;
		leanX = ([-1, step, step, 0] as const)[phase] ?? 0;
	}

	const out = new Uint8Array(sz * sz);
	for (let r = 0; r < sz; r++) {
		for (let c = 0; c < sz; c++) {
			const v = idle[r * sz + c] ?? 0;
			if (v <= 1) continue;
			const nr = r < legSplit ? r + bobY : Math.min(sz - 2, r + (action === "jump" && phase === 0 ? 1 : bobY));
			const nc = r < legSplit ? c + leanX : c + (c <= xMid ? legL : legR);
			if (nr >= 1 && nr < sz - 1 && nc >= 1 && nc < sz - 1) out[nr * sz + nc] = v;
		}
	}
	if (action === "attack" && (phase === 1 || phase === 2)) {
		const ar = Math.min(sz - 3, Math.max(2, (yTop + yBot) >> 1));
		const sx = Math.min(sz - 2, xRight + leanX + 1);
		out[ar * sz + sx] = 7;
		if (phase === 2) {
			if (sx + 1 < sz - 1) out[ar * sz + sx + 1] = 7;
			if (ar - 1 >= 1) out[(ar - 1) * sz + sx] = 6;
			if (ar + 1 < sz - 1) out[(ar + 1) * sz + sx] = 6;
		}
	}
	return applySpriteGuardrails(out, sz, action, phase);
}

/** Block-medoid RGBA -> 8-role semantic quantizer (0 AA blur, preserves dominant silhouette & extracts custom palette). */
function quantizeRgbaToRoles(
	rgba: Uint8Array,
	srcW: number,
	srcH: number,
	targetSize: 16 | 24,
): { readonly grid: Uint8Array; readonly customPalette: RolePalette } {
	let minX = srcW;
	let maxX = -1;
	let minY = srcH;
	let maxY = -1;
	for (let y = 0; y < srcH; y++) {
		for (let x = 0; x < srcW; x++) {
			if ((rgba[(y * srcW + x) * 4 + 3] ?? 0) >= 120) {
				if (x < minX) minX = x;
				if (x > maxX) maxX = x;
				if (y < minY) minY = y;
				if (y > maxY) maxY = y;
			}
		}
	}
	if (maxX < minX) {
		return { grid: new Uint8Array(targetSize * targetSize), customPalette: PIXEL_FORGE_PALETTES.hero_orange };
	}
	const cw = maxX - minX + 1;
	const ch = maxY - minY + 1;
	const inner = targetSize - 2;
	const scale = Math.min(inner / cw, inner / ch);
	const nw = Math.max(1, Math.round(cw * scale));
	const nh = Math.max(1, Math.round(ch * scale));
	const ox = (targetSize - nw) >> 1;
	const oy = targetSize - 1 - nh;

	const fgIdx: number[] = [];
	const fgR: number[] = [];
	const fgG: number[] = [];
	const fgB: number[] = [];
	const fgLum: number[] = [];
	const fgChroma: number[] = [];
	const fgHue: number[] = [];
	const hueBins = new Int32Array(12);

	for (let r = 0; r < nh; r++) {
		const y0 = minY + Math.floor((r * ch) / nh);
		const y1 = Math.max(y0 + 1, minY + Math.floor(((r + 1) * ch) / nh));
		for (let c = 0; c < nw; c++) {
			const x0 = minX + Math.floor((c * cw) / nw);
			const x1 = Math.max(x0 + 1, minX + Math.floor(((c + 1) * cw) / nw));
			let cnt = 0;
			let total = 0;
			let sr = 0;
			let sg = 0;
			let sb = 0;
			for (let py = y0; py < y1; py++) {
				for (let px = x0; px < x1; px++) {
					total++;
					const o = (py * srcW + px) * 4;
					if ((rgba[o + 3] ?? 0) >= 120) {
						cnt++;
						sr += rgba[o] ?? 0;
						sg += rgba[o + 1] ?? 0;
						sb += rgba[o + 2] ?? 0;
					}
				}
			}
			if (cnt / Math.max(1, total) < 0.42) continue;
			const mr = sr / cnt;
			const mg = sg / cnt;
			const mb = sb / cnt;
			let bestD = 1e9;
			let br = mr;
			let bg = mg;
			let bb = mb;
			for (let py = y0; py < y1; py++) {
				for (let px = x0; px < x1; px++) {
					const o = (py * srcW + px) * 4;
					if ((rgba[o + 3] ?? 0) < 120) continue;
					const pr = rgba[o] ?? 0;
					const pg = rgba[o + 1] ?? 0;
					const pb = rgba[o + 2] ?? 0;
					const d = (pr - mr) ** 2 + (pg - mg) ** 2 + (pb - mb) ** 2;
					if (d < bestD) {
						bestD = d;
						br = pr;
						bg = pg;
						bb = pb;
					}
				}
			}
			const rn = br / 255;
			const gn = bg / 255;
			const bn = bb / 255;
			const mx = Math.max(rn, gn, bn);
			const mn = Math.min(rn, gn, bn);
			const chr = mx - mn;
			const lum = 0.299 * rn + 0.587 * gn + 0.114 * bn;
			let hue = 0;
			if (chr > 1e-4) {
				if (mx === rn) hue = (((60 * ((gn - bn) / chr)) % 360) + 360) % 360;
				else if (mx === gn) hue = 60 * ((bn - rn) / chr) + 120;
				else hue = 60 * ((rn - gn) / chr) + 240;
				const bin = Math.min(11, Math.floor(hue / 30));
				hueBins[bin] = (hueBins[bin] ?? 0) + 1;
			}
			fgIdx.push((oy + r) * targetSize + (ox + c));
			fgR.push(br);
			fgG.push(bg);
			fgB.push(bb);
			fgLum.push(lum);
			fgChroma.push(chr);
			fgHue.push(hue);
		}
	}

	let domBin = 0;
	for (let i = 1; i < 12; i++) if ((hueBins[i] ?? 0) > (hueBins[domBin] ?? 0)) domBin = i;
	const domHue = (domBin + 0.5) * 30;

	const primLums: number[] = [];
	const secLums: number[] = [];
	const kind = new Uint8Array(fgIdx.length);
	for (let i = 0; i < fgIdx.length; i++) {
		const hVal = fgHue[i] ?? 0;
		const lVal = fgLum[i] ?? 0;
		const cVal = fgChroma[i] ?? 0;
		const hd = Math.min(Math.abs(hVal - domHue), 360 - Math.abs(hVal - domHue));
		if ((lVal > 0.72 && cVal > 0.35 && hd > 35) || (lVal > 0.8 && cVal > 0.45)) {
			kind[i] = 2;
		} else if (cVal > 0.18 && hd > 42) {
			kind[i] = 1;
			secLums.push(lVal);
		} else {
			kind[i] = 0;
			primLums.push(lVal);
		}
	}
	primLums.sort((a, b) => a - b);
	secLums.sort((a, b) => a - b);
	const p30 = primLums[Math.floor(primLums.length * 0.3)] ?? 0.35;
	const p72 = primLums[Math.floor(primLums.length * 0.72)] ?? 0.65;
	const s50 = secLums[Math.floor(secLums.length * 0.5)] ?? 0.5;

	const rawGrid = new Uint8Array(targetSize * targetSize);
	const sums = Array.from({ length: 8 }, () => [0, 0, 0, 0]);
	for (let i = 0; i < fgIdx.length; i++) {
		const k = kind[i] ?? 0;
		const lVal = fgLum[i] ?? 0;
		const role = k === 2 ? 7 : k === 1 ? (lVal >= s50 ? 6 : 5) : lVal <= p30 ? 2 : lVal >= p72 ? 4 : 3;
		rawGrid[fgIdx[i] ?? 0] = role;
		const acc = sums[role];
		if (acc) {
			acc[0] = (acc[0] ?? 0) + (fgR[i] ?? 0);
			acc[1] = (acc[1] ?? 0) + (fgG[i] ?? 0);
			acc[2] = (acc[2] ?? 0) + (fgB[i] ?? 0);
			acc[3] = (acc[3] ?? 0) + 1;
		}
	}
	const pal: RgbaTuple[] = [
		[0, 0, 0, 0],
		[20, 18, 26, 255],
	];
	for (let r = 2; r < 8; r++) {
		const acc = sums[r];
		if (acc && (acc[3] ?? 0) > 0) {
			const n = acc[3] ?? 1;
			pal.push([Math.round((acc[0] ?? 0) / n), Math.round((acc[1] ?? 0) / n), Math.round((acc[2] ?? 0) / n), 255]);
		} else {
			pal.push(PIXEL_FORGE_PALETTES.hero_orange[r] ?? [200, 200, 200, 255]);
		}
	}
	return {
		grid: applySpriteGuardrails(rawGrid, targetSize, "walk", 0),
		customPalette: pal as unknown as RolePalette,
	};
}

// --- Zero-dependency PNG RGBA encoder & decoder (Node zlib built-in) ---

const CRC_TABLE = (() => {
	const t = new Uint32Array(256);
	for (let n = 0; n < 256; n++) {
		let c = n;
		for (let k = 0; k < 8; k++) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
		t[n] = c >>> 0;
	}
	return t;
})();

function crc32(buf: Uint8Array): number {
	let c = 0xffffffff;
	for (let i = 0; i < buf.length; i++) {
		c = (CRC_TABLE[(c ^ (buf[i] ?? 0)) & 0xff] ?? 0) ^ (c >>> 8);
	}
	return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Uint8Array): Buffer {
	const out = Buffer.allocUnsafe(12 + data.length);
	out.writeUInt32BE(data.length, 0);
	out.write(type, 4, 4, "ascii");
	out.set(data, 8);
	out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
	return out;
}

/** Encodes an RGBA pixel buffer into a spec-compliant transparent 32-bit PNG (0 external deps). */
export function encodeRgbaPng(width: number, height: number, rgba: Uint8Array): Buffer {
	if (
		!Number.isInteger(width) ||
		!Number.isInteger(height) ||
		width <= 0 ||
		height <= 0 ||
		width > MAX_PNG_DIM ||
		height > MAX_PNG_DIM
	) {
		throw new RangeError(`pixel-forge: invalid PNG dimensions (${width}x${height}, max ${MAX_PNG_DIM})`);
	}
	const needed = width * height * 4;
	if (rgba.length < needed) {
		throw new RangeError(`pixel-forge: rgba buffer too small (${rgba.length} < ${needed})`);
	}
	const ihdr = Buffer.alloc(13);
	ihdr.writeUInt32BE(width, 0);
	ihdr.writeUInt32BE(height, 4);
	ihdr[8] = 8; // bit depth
	ihdr[9] = 6; // color type RGBA
	const stride = width * 4;
	const raw = Buffer.alloc(height * (stride + 1));
	for (let y = 0; y < height; y++) {
		raw[y * (stride + 1)] = 0; // filter None
		raw.set(rgba.subarray(y * stride, (y + 1) * stride), y * (stride + 1) + 1);
	}
	const compressed = deflateSync(raw, { level: 9 });
	return Buffer.concat([
		Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
		pngChunk("IHDR", ihdr),
		pngChunk("IDAT", compressed),
		pngChunk("IEND", Buffer.alloc(0)),
	]);
}

function paethPredictor(a: number, b: number, c: number): number {
	const p = a + b - c;
	const pa = Math.abs(p - a);
	const pb = Math.abs(p - b);
	const pc = Math.abs(p - c);
	return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

/** Minimal zero-dep PNG decoder supporting 8-bit RGB, RGBA, Grayscale, Grayscale+Alpha, and Indexed PNGs. */
export function decodePngRgba(png: Buffer): {
	readonly width: number;
	readonly height: number;
	readonly rgba: Uint8Array;
} {
	if (png.length < 24 || png.readUInt32BE(0) !== 0x89504e47 || png.readUInt32BE(4) !== 0x0d0a1a0a) {
		throw new Error("pixel-forge: invalid PNG signature");
	}
	let width = 0;
	let height = 0;
	let bitDepth = 8;
	let colorType = 6;
	let interlaceMethod = 0;
	let plte: Buffer | null = null;
	let trns: Buffer | null = null;
	const idatParts: Buffer[] = [];
	let off = 8;
	while (off + 8 <= png.length) {
		const len = png.readUInt32BE(off);
		if (off + 12 + len > png.length) {
			throw new Error("pixel-forge: truncated PNG chunk");
		}
		const type = png.toString("ascii", off + 4, off + 8);
		const data = png.subarray(off + 8, off + 8 + len);
		if (type === "IHDR") {
			if (data.length < 13) throw new Error("pixel-forge: invalid PNG IHDR");
			width = data.readUInt32BE(0);
			height = data.readUInt32BE(4);
			bitDepth = data[8] ?? 8;
			colorType = data[9] ?? 6;
			interlaceMethod = data[12] ?? 0;
		} else if (type === "PLTE") {
			plte = data;
		} else if (type === "tRNS") {
			trns = data;
		} else if (type === "IDAT") {
			idatParts.push(data);
		} else if (type === "IEND") {
			break;
		}
		off += 12 + len;
	}
	if (width <= 0 || height <= 0 || width > MAX_PNG_DIM || height > MAX_PNG_DIM || bitDepth !== 8) {
		throw new Error(`pixel-forge: unsupported PNG format (${width}x${height}, depth=${bitDepth})`);
	}
	if (interlaceMethod !== 0) {
		throw new Error(`pixel-forge: interlaced PNG not supported (interlace=${interlaceMethod})`);
	}
	if (colorType === 3 && plte === null) {
		throw new Error("pixel-forge: indexed PNG missing PLTE palette chunk");
	}
	if (idatParts.length === 0) {
		throw new Error("pixel-forge: PNG missing IDAT image data");
	}
	const bpp =
		colorType === 6 ? 4 : colorType === 2 ? 3 : colorType === 4 ? 2 : colorType === 0 || colorType === 3 ? 1 : 0;
	if (bpp === 0) throw new Error(`pixel-forge: unsupported PNG colorType ${colorType}`);
	const stride = width * bpp;
	const expectedBytes = height * (stride + 1);
	if (expectedBytes > MAX_PNG_INFLATE_BYTES) {
		throw new Error(`pixel-forge: PNG image exceeds inflate limit (${expectedBytes} > ${MAX_PNG_INFLATE_BYTES})`);
	}
	const inflated = inflateSync(Buffer.concat(idatParts), { maxOutputLength: expectedBytes });
	if (inflated.length < expectedBytes) {
		throw new Error(`pixel-forge: truncated PNG IDAT payload (${inflated.length} < ${expectedBytes})`);
	}
	const recon = new Uint8Array(height * stride);
	for (let y = 0; y < height; y++) {
		const f = inflated[y * (stride + 1)] ?? 0;
		if (f > 4) throw new Error(`pixel-forge: invalid PNG scanline filter ${f}`);
		const srcOff = y * (stride + 1) + 1;
		const dstOff = y * stride;
		for (let i = 0; i < stride; i++) {
			const raw = inflated[srcOff + i] ?? 0;
			const a = i >= bpp ? (recon[dstOff + i - bpp] ?? 0) : 0;
			const b = y > 0 ? (recon[dstOff - stride + i] ?? 0) : 0;
			const c = y > 0 && i >= bpp ? (recon[dstOff - stride + i - bpp] ?? 0) : 0;
			let val = raw;
			if (f === 1) val = (raw + a) & 0xff;
			else if (f === 2) val = (raw + b) & 0xff;
			else if (f === 3) val = (raw + ((a + b) >> 1)) & 0xff;
			else if (f === 4) val = (raw + paethPredictor(a, b, c)) & 0xff;
			recon[dstOff + i] = val;
		}
	}
	const rgba = new Uint8Array(width * height * 4);
	const rgbKey =
		colorType === 2 && trns !== null && trns.length >= 6
			? [trns.readUInt16BE(0), trns.readUInt16BE(2), trns.readUInt16BE(4)]
			: null;
	const grayKey = colorType === 0 && trns !== null && trns.length >= 2 ? trns.readUInt16BE(0) : null;
	for (let i = 0; i < width * height; i++) {
		const o = i * 4;
		if (colorType === 6) {
			rgba[o] = recon[o] ?? 0;
			rgba[o + 1] = recon[o + 1] ?? 0;
			rgba[o + 2] = recon[o + 2] ?? 0;
			rgba[o + 3] = recon[o + 3] ?? 255;
		} else if (colorType === 2) {
			const r = recon[i * 3] ?? 0;
			const g = recon[i * 3 + 1] ?? 0;
			const b = recon[i * 3 + 2] ?? 0;
			rgba[o] = r;
			rgba[o + 1] = g;
			rgba[o + 2] = b;
			rgba[o + 3] = rgbKey !== null && r === rgbKey[0] && g === rgbKey[1] && b === rgbKey[2] ? 0 : 255;
		} else if (colorType === 3 && plte !== null) {
			const idx = recon[i] ?? 0;
			rgba[o] = plte[idx * 3] ?? 0;
			rgba[o + 1] = plte[idx * 3 + 1] ?? 0;
			rgba[o + 2] = plte[idx * 3 + 2] ?? 0;
			rgba[o + 3] = trns && idx < trns.length ? (trns[idx] ?? 255) : 255;
		} else if (colorType === 4) {
			const v = recon[i * 2] ?? 0;
			rgba[o] = v;
			rgba[o + 1] = v;
			rgba[o + 2] = v;
			rgba[o + 3] = recon[i * 2 + 1] ?? 255;
		} else {
			const v = recon[i] ?? 0;
			rgba[o] = v;
			rgba[o + 1] = v;
			rgba[o + 2] = v;
			rgba[o + 3] = grayKey !== null && v === grayKey ? 0 : 255;
		}
	}
	return { width, height, rgba };
}

function packStripRgba(grids: readonly Uint8Array[], sz: number, palette: RolePalette): Uint8Array {
	const width = grids.length * sz;
	const rgba = new Uint8Array(width * sz * 4);
	for (let i = 0; i < grids.length; i++) {
		const g = grids[i];
		if (!g) continue;
		const ox = i * sz;
		for (let r = 0; r < sz; r++) {
			for (let c = 0; c < sz; c++) {
				const col = palette[(g[r * sz + c] ?? 0) & 7] ?? [0, 0, 0, 0];
				const dst = (r * width + ox + c) * 4;
				rgba[dst] = col[0];
				rgba[dst + 1] = col[1];
				rgba[dst + 2] = col[2];
				rgba[dst + 3] = col[3];
			}
		}
	}
	return rgba;
}

/**
 * Forges a crisp transparent 16x16 (default) or 24x24 (hero/boss) pixel-art PNG strip via the built-in
 * Micro-WASM SIMD128 engine and caches it deterministically in `cache` (e.g. `ArcadeStore.forged_assets`).
 * Zero host filesystem paths or external asset sidecars required.
 */
export async function forgePixelAsset(
	req: ForgeRequest,
	options: {
		readonly baseUrl?: string;
		readonly cache: ForgeCache;
		readonly readSourcePng?: (sourcePath: string) => Promise<Buffer | null>;
	},
): Promise<ForgeResult> {
	const t0 = performance.now();
	const baseUrl = (options.baseUrl ?? FORGE_PATH).trim().replace(/\/+$/, "");
	const frameSize: 16 | 24 = req.size === 24 ? 24 : 16;
	const seed = Math.trunc(req.seed ?? 1985) | 0;
	const material: ForgeMaterial = req.material ?? "moss";
	const archetype: ForgeArchetype = req.archetype ?? "hero";
	const actions: ForgeAction[] =
		req.actions && req.actions.length > 0 ? [...new Set(req.actions)] : ["walk", "jump", "attack"];
	const paletteName = req.palette ?? (req.kind === "autotile" ? "overworld_moss" : "hero_orange");
	const customColors = req.customColors ? req.customColors.map((c) => c.trim().replace(/^#/, "").toLowerCase()) : [];
	const cachePaletteKey =
		req.kind === "quantize" && req.palette === undefined && customColors.length === 0 ? "__source__" : paletteName;
	const sourcePath = (req.sourcePath ?? "").trim().replace(/^\/+/, "");

	let quantizeSrcBuf: Buffer | null = null;
	let quantizeSrcHash: string | null = null;
	if (req.kind === "quantize") {
		if (!sourcePath || sourcePath.includes("..") || !FORGE_SOURCE_PATH_RE.test(sourcePath)) {
			throw new Error("pixel-forge: sourcePath must be a valid local PNG path");
		}
		quantizeSrcBuf = options.readSourcePng ? await options.readSourcePng(sourcePath) : null;
		if (quantizeSrcBuf === null) {
			throw new Error(`pixel-forge: source PNG not found: ${sourcePath}`);
		}
		quantizeSrcHash = createHash("sha256").update(quantizeSrcBuf).digest("hex").slice(0, 16);
	}

	const frameNames: string[] =
		req.kind === "autotile"
			? [...NINE_NAMES]
			: ["idle", ...actions.flatMap((a) => [0, 1, 2, 3].map((p) => `${a}_${p}`))];
	const frameCount = frameNames.length;
	const width = frameCount * frameSize;
	const height = frameSize;
	const layoutTag = `[strip ${frameCount}x(${frameSize}x${frameSize})]`;

	const hashKey = createHash("sha256")
		.update(
			JSON.stringify({
				v: FORGE_CACHE_VERSION,
				kind: req.kind,
				frameSize,
				material: req.kind === "autotile" ? material : null,
				archetype: req.kind === "sprite" ? archetype : null,
				actions: req.kind === "autotile" ? null : actions,
				paletteName: cachePaletteKey,
				customColors,
				seed: req.kind === "quantize" ? null : seed,
				sourcePath: req.kind === "quantize" ? sourcePath : null,
				sourceHash: quantizeSrcHash,
			}),
		)
		.digest("hex")
		.slice(0, 16);

	const relPath = `pf-${hashKey}.png`;
	const url = `${baseUrl}/${relPath}`;

	const cachedBuf = await options.cache.get(hashKey);
	if (cachedBuf !== null) {
		return {
			hash: hashKey,
			relPath,
			url,
			width,
			height,
			frameSize,
			frameCount,
			layoutTag,
			frameNames,
			cached: true,
			inferMs: Math.round((performance.now() - t0) * 100) / 100,
		};
	}

	const rt = await getWasmRuntime();
	let palette = resolvePalette(paletteName, customColors);
	let grids: Uint8Array[];

	if (req.kind === "autotile") {
		const z = sampleGaussian16(seed);
		const matIdx = MATERIAL_INDEX[material];
		const inpOff = OFF_INP >> 2;
		const raw16: Uint8Array[] = [];
		for (let k = 0; k < 9; k++) {
			rt.f32.fill(0, inpOff, inpOff + 32);
			rt.f32.set(z, inpOff);
			const mk = NINE_MASKS[k] ?? [0, 0, 0, 0];
			rt.f32[inpOff + 16] = mk[0];
			rt.f32[inpOff + 17] = mk[1];
			rt.f32[inpOff + 18] = mk[2];
			rt.f32[inpOff + 19] = mk[3];
			rt.f32[inpOff + 20 + matIdx] = 1.0;
			rt.exports.infer_autotile(OFF_INP, OFF_AT_W, OFF_SCR, OFF_OUT);
			raw16.push(rt.u8.slice(OFF_OUT, OFF_OUT + 256));
		}
		const clean16 = applyAutotileGuardrails(raw16, 16);
		grids = frameSize === 24 ? applyAutotileGuardrails(clean16.map(scaleTile16To24), 24) : clean16;
	} else if (req.kind === "sprite") {
		const idle = synthesizeIdleAnchor(archetype, frameSize, seed);
		grids = [idle];
		const useWasmNeural =
			frameSize === 16 &&
			(archetype === "hero" ||
				archetype === "knight" ||
				archetype === "slime" ||
				archetype === "robot" ||
				archetype === "wizard");
		if (useWasmNeural) {
			rt.u8.set(idle, OFF_IDLE);
			for (const act of actions) {
				const aId = ACTION_INDEX[act];
				for (let ph = 0; ph < 4; ph++) {
					rt.exports.infer_anim_frame(OFF_IDLE, aId, ph, OFF_AN_W, OFF_SCR, OFF_OUT);
					grids.push(applySpriteGuardrails(rt.u8.slice(OFF_OUT, OFF_OUT + 256), 16, act, ph));
				}
			}
		} else {
			for (const act of actions) {
				for (let ph = 0; ph < 4; ph++) {
					grids.push(animatePixelWarp(idle, frameSize, act, ph));
				}
			}
		}
	} else {
		const decoded = decodePngRgba(quantizeSrcBuf!);
		const quantized = quantizeRgbaToRoles(decoded.rgba, decoded.width, decoded.height, frameSize);
		if (req.palette === undefined && customColors.length === 0) {
			palette = quantized.customPalette;
		}
		grids = [quantized.grid];
		for (const act of actions) {
			for (let ph = 0; ph < 4; ph++) {
				grids.push(animatePixelWarp(quantized.grid, frameSize, act, ph));
			}
		}
	}

	const rgba = packStripRgba(grids, frameSize, palette);
	const pngBytes = encodeRgbaPng(width, height, rgba);
	await options.cache.put(hashKey, pngBytes);

	return {
		hash: hashKey,
		relPath,
		url,
		width,
		height,
		frameSize,
		frameCount,
		layoutTag,
		frameNames,
		cached: false,
		inferMs: Math.round((performance.now() - t0) * 100) / 100,
	};
}

let cachedRuntimeJs: string | undefined;

/**
 * Generates the Mode 3 self-contained browser runtime bundle (`pixel-forge.min.js`) from the single
 * embedded WASM/weights source (`pixel-forge-data.ts`). Zero `fetch()`, 100% `connect-src 'none'` safe!
 */
export function buildPixelForgeRuntimeJs(): string {
	if (cachedRuntimeJs !== undefined) return cachedRuntimeJs;
	cachedRuntimeJs = `/*! Arcade GameLab Pixel Forge v1.0 | Copyright (c) 2026 Marsmensch | Zero-fetch Micro-WASM SIMD128 Engine (MIT) */
(function(G){
"use strict";
const WASM_B64="${WASM_B64}";
const AT_B64="${AT_B64}";
const AN_B64="${AN_B64}";
const OFF_AT=0,OFF_AN=53248,OFF_INP=118784,OFF_IDLE=118912,OFF_SCR=119296,OFF_OUT=152064;
const MAT=Object.freeze({brick:0,stone:1,moss:2,wood:3,metal:4,basalt:5});
const ACT=Object.freeze({walk:0,jump:1,attack:2});
const MASKS=[[1,0,1,0],[1,0,0,0],[1,0,0,1],[0,0,1,0],[0,0,0,0],[0,0,0,1],[0,1,1,0],[0,1,0,0],[0,1,0,1]];
const hasOwn=Object.hasOwn||((o,k)=>Object.prototype.hasOwnProperty.call(o,k));
const PALETTES=(function(p){for(const k of Object.keys(p)){for(const c of p[k])Object.freeze(c);Object.freeze(p[k]);}return Object.freeze(p);})(${JSON.stringify(PIXEL_FORGE_PALETTES)});
function parseHex(s){
if(typeof s!=="string")return null;
const c=s.trim().replace(/^#/,"");
if(!/^[0-9a-fA-F]{6}$/.test(c))return null;
return[Number.parseInt(c.slice(0,2),16),Number.parseInt(c.slice(2,4),16),Number.parseInt(c.slice(4,6),16),255];
}
function resolvePal(p,fb){
const base=hasOwn(PALETTES,fb)?PALETTES[fb]:PALETTES.hero_orange;
if(typeof p==="string")return hasOwn(PALETTES,p)?PALETTES[p]:base;
if(Array.isArray(p)){
const out=base.map((c)=>c.slice());
const hasStr=p.some((x)=>typeof x==="string");
const off=hasStr&&p.length<=7?1:0;
for(let i=0;i<p.length&&i+off<8;i++){
const e=p[i];
if(typeof e==="string"){const h=parseHex(e);if(h)out[i+off]=h;}
else if(Array.isArray(e)&&e.length>=3){out[i+off]=[e[0]|0,e[1]|0,e[2]|0,e.length>=4?e[3]|0:255];}
}
return out;
}
return base;
}
function b64u8(s){
if(typeof Buffer==="function"){const b=Buffer.from(s,"base64");return new Uint8Array(b.buffer,b.byteOffset,b.byteLength);}
const bin=atob(s),out=new Uint8Array(bin.length);for(let i=0;i<bin.length;i++)out[i]=bin.charCodeAt(i);return out;
}
function rng32(seed){let s=seed|0;return function(){s=(s+0x6d2b79f5)|0;let t=Math.imul(s^(s>>>15),1|s);t=(t+Math.imul(t^(t>>>7),61|t))^t;return((t^(t>>>14))>>>0)/4294967296;};}
function z16(seed){const r=rng32(seed),z=new Float32Array(16);for(let i=0;i<16;i++){let u=0,v=0;while(!u)u=r();while(!v)v=r();z[i]=Math.max(-1.2,Math.min(1.2,Math.sqrt(-2*Math.log(u))*Math.cos(2*Math.PI*v)*0.9));}return z;}
function guardTile(tiles,sz){
return tiles.map((raw,k)=>{
const g=raw.slice(),m=MASKS[k];
for(let r=1;r<sz-1;r++)for(let c=1;c<sz-1;c++){const n=g[(r-1)*sz+c];if(n===g[(r+1)*sz+c]&&n===g[r*sz+c-1]&&n===g[r*sz+c+1]&&g[r*sz+c]!==n&&g[r*sz+c]!==7)g[r*sz+c]=n;}
if(m[0])for(let c=1;c<sz-1;c++)g[c]=1;if(m[1])for(let c=1;c<sz-1;c++)g[(sz-1)*sz+c]=1;
if(m[2])for(let r=1;r<sz-1;r++)g[r*sz]=1;if(m[3])for(let r=1;r<sz-1;r++)g[r*sz+sz-1]=1;
if(!m[0]&&!m[1]&&!m[2]&&!m[3]){for(let i=0;i<sz*sz;i++)if(!g[i])g[i]=3;for(let r=0;r<sz;r++)g[r*sz+sz-1]=g[r*sz];for(let c=0;c<sz;c++)g[(sz-1)*sz+c]=g[c];}
return g;
});
}
function guardSprite(grid,sz,act,ph){
const out=grid.slice();
for(let r=0;r<sz;r++)for(let c=0;c<sz;c++){const v=out[r*sz+c];if(!v||(act==="attack"&&v===7))continue;if(!((r>0&&out[(r-1)*sz+c]>0)||(r<sz-1&&out[(r+1)*sz+c]>0)||(c>0&&out[r*sz+c-1]>0)||(c<sz-1&&out[r*sz+c+1]>0)))out[r*sz+c]=0;}
const sn=out.slice();
for(let r=0;r<sz;r++)for(let c=0;c<sz;c++){if(out[r*sz+c])continue;if((r>0&&sn[(r-1)*sz+c]>1)||(r<sz-1&&sn[(r+1)*sz+c]>1)||(c>0&&sn[r*sz+c-1]>1)||(c<sz-1&&sn[r*sz+c+1]>1))out[r*sz+c]=1;}
if((act==="walk"&&(ph===0||ph===2))||(act==="attack"&&ph!==2)){
let bot=-1;for(let r=sz-1;r>=0;r--){for(let c=0;c<sz;c++)if(out[r*sz+c]>0){bot=r;break;}if(bot>=0)break;}
if(bot>=sz-4&&bot<sz-1){const sh=sz-1-bot,al=new Uint8Array(sz*sz);al.set(out.subarray(0,(sz-sh)*sz),sh*sz);return al;}
}
return out;
}
function scale16to24(s){const d=new Uint8Array(576);for(let r=0;r<24;r++){const sr=Math.min(15,(r*16/24)|0);for(let c=0;c<24;c++)d[r*24+c]=s[sr*16+Math.min(15,(c*16/24)|0)];}return d;}
function warpOod(idle,sz,act,ph){
ph=(ph|0)&3;
let yT=sz,yB=-1,xS=0,xC=0,xR=0;
for(let r=0;r<sz;r++)for(let c=0;c<sz;c++)if(idle[r*sz+c]>1){if(r<yT)yT=r;if(r>yB)yB=r;if(c>xR)xR=c;xS+=c;xC++;}
if(!xC)return idle.slice();
const xM=Math.round(xS/xC),ls=Math.max(yT+2,yB-Math.max(1,(yB-yT)>>2)),st=sz===24?2:1;
let bY=0,lL=0,lR=0,ln=0;
if(act==="walk"){bY=(ph===1||ph===3)?-1:0;lL=[-st,0,st,0][ph];lR=[st,0,-st,0][ph];}
else if(act==="jump"){bY=[1,-st-1,-st-2,-1][ph];lL=[0,-1,-1,0][ph];lR=[0,1,1,0][ph];}
else{bY=[0,0,-1,0][ph];ln=[-1,st,st,0][ph];}
const o=new Uint8Array(sz*sz);
for(let r=0;r<sz;r++)for(let c=0;c<sz;c++){const v=idle[r*sz+c];if(v<=1)continue;const nr=r<ls?r+bY:Math.min(sz-2,r+(act==="jump"&&ph===0?1:bY)),nc=r<ls?c+ln:c+(c<=xM?lL:lR);if(nr>=1&&nr<sz-1&&nc>=1&&nc<sz-1)o[nr*sz+nc]=v;}
if(act==="attack"&&(ph===1||ph===2)){const ar=Math.min(sz-3,Math.max(2,(yT+yB)>>1)),sx=Math.min(sz-2,xR+ln+1);o[ar*sz+sx]=7;if(ph===2){if(sx+1<sz-1)o[ar*sz+sx+1]=7;if(ar-1>=1)o[(ar-1)*sz+sx]=6;if(ar+1<sz-1)o[(ar+1)*sz+sx]=6;}}
return guardSprite(o,sz,act,ph);
}
function packRgba(grids,sz,pal){
const w=grids.length*sz,rgba=new Uint8ClampedArray(w*sz*4);
for(let i=0;i<grids.length;i++){const g=grids[i],ox=i*sz;for(let r=0;r<sz;r++)for(let c=0;c<sz;c++){const col=pal[g[r*sz+c]&7]||[0,0,0,0],d=(r*w+ox+c)*4;rgba[d]=col[0];rgba[d+1]=col[1];rgba[d+2]=col[2];rgba[d+3]=col[3];}}
return{width:w,height:sz,rgba};
}
function toCanvas(packed){
if(typeof document==="undefined")return null;
const cv=document.createElement("canvas");cv.width=packed.width;cv.height=packed.height;
const ctx=cv.getContext("2d");if(ctx)ctx.putImageData(new ImageData(packed.rgba,packed.width,packed.height),0,0);return cv;
}
let rtP=null;
function ready(){
if(!rtP){
rtP=(async()=>{
const mem=new WebAssembly.Memory({initial:4,maximum:4});
const tbl=new WebAssembly.Table({initial:0,element:"anyfunc"});
const sp=new WebAssembly.Global({value:"i32",mutable:true},262144);
const {instance}=await WebAssembly.instantiate(b64u8(WASM_B64),{env:{__linear_memory:mem,__indirect_function_table:tbl,__stack_pointer:sp}});
const am=instance.exports.memory||mem;
const u8=new Uint8Array(am.buffer),f32=new Float32Array(am.buffer);
u8.set(b64u8(AT_B64),OFF_AT);u8.set(b64u8(AN_B64),OFF_AN);
const ex=instance.exports;
return {
palettes:PALETTES,
autotile(opts){
const o=opts||{},sz=o.size===24?24:16,mat=(typeof o.material==="string"&&hasOwn(MAT,o.material))?MAT[o.material]:MAT.moss,pal=resolvePal(o.palette,"overworld_moss");
const z=z16(o.seed==null?1985:o.seed),io=OFF_INP>>2,raw=[];
for(let k=0;k<9;k++){f32.fill(0,io,io+32);f32.set(z,io);const m=MASKS[k];f32[io+16]=m[0];f32[io+17]=m[1];f32[io+18]=m[2];f32[io+19]=m[3];f32[io+20+mat]=1;ex.infer_autotile(OFF_INP,OFF_AT,OFF_SCR,OFF_OUT);raw.push(u8.slice(OFF_OUT,OFF_OUT+256));}
const g16=guardTile(raw,16),grids=sz===24?guardTile(g16.map(scale16to24),24):g16,packed=packRgba(grids,sz,pal);
return{grids,width:packed.width,height:packed.height,rgba:packed.rgba,frameSize:sz,canvas:toCanvas(packed)};
},
animate(idle,opts){
if(!idle||!(ArrayBuffer.isView(idle)||Array.isArray(idle))||(idle.length!==256&&idle.length!==576))throw new RangeError("pixel-forge: idle must be a TypedArray or Array of length 256 (16x16) or 576 (24x24)");
const o=opts||{},sz=idle.length===576?24:16,idleU8=idle instanceof Uint8Array?idle.slice():Uint8Array.from(idle);
const rawActs=Array.isArray(o.actions)?o.actions:["walk","jump","attack"];
const acts=rawActs.filter((a)=>typeof a==="string"&&hasOwn(ACT,a)).slice(0,16);
const pal=resolvePal(o.palette,"hero_orange");
const grids=[idleU8],useWasm=sz===16&&o.mode!=="ood";
if(useWasm){u8.fill(0,OFF_IDLE,OFF_IDLE+256);u8.set(idleU8,OFF_IDLE);for(const a of acts){const ai=ACT[a];for(let p=0;p<4;p++){ex.infer_anim_frame(OFF_IDLE,ai,p,OFF_AN,OFF_SCR,OFF_OUT);grids.push(guardSprite(u8.slice(OFF_OUT,OFF_OUT+256),16,a,p));}}}
else{for(const a of acts)for(let p=0;p<4;p++)grids.push(warpOod(idleU8,sz,a,p));}
const packed=packRgba(grids,sz,pal);
return{grids,width:packed.width,height:packed.height,rgba:packed.rgba,frameSize:sz,canvas:toCanvas(packed)};
}
};
})().catch((e)=>{rtP=null;throw e;});
}
return rtP;
}
G.GameLabPixelForge={ready,palettes:PALETTES,animatePixelWarp:warpOod};
})(typeof globalThis!=="undefined"?globalThis:window);
`;
	return cachedRuntimeJs;
}
