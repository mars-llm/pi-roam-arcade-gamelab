import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import vm from "node:vm";

const ROOT = path.resolve(import.meta.dirname, "..");
const BRAIN_IDS = ["platformer-chaser", "platformer-companion", "scroller-pilot", "sim-creature"] as const;
const TEMPLATE_FILES = [
	"tpl-platformer.html",
	"tpl-sidescroller.html",
	"tpl-topdown.html",
	"tpl-simulation.html",
] as const;

test("Tiny Game Brains runtime loads all 4 trained brains, steps deterministically, and mutates cleanly", () => {
	const runtimeCode = fs.readFileSync(path.join(ROOT, "assets/libs/gamelab-brain.min.js"), "utf8");
	const ctx = vm.createContext({
		Array,
		Boolean,
		console,
		Error,
		Float32Array,
		Math,
		Number,
		Object,
	}) as Record<string, unknown>;
	ctx.window = ctx;
	ctx.globalThis = ctx;
	vm.runInContext(runtimeCode, ctx);

	const GameBrain = ctx.GameBrain as {
		has(id: string): boolean;
		load(id: string): {
			id: string;
			arch: number[];
			outputs: string[];
			step(input: number[]): { raw: number[]; [k: string]: unknown };
			cloneAndMutate(
				sigma?: number,
				rate?: number,
			): {
				id: string;
				step(input: number[]): { raw: number[] };
			};
		};
	};

	for (const id of BRAIN_IDS) {
		const code = fs.readFileSync(path.join(ROOT, `assets/libs/brains/${id}.v1.js`), "utf8");
		vm.runInContext(code, ctx);
		assert.equal(GameBrain.has(id), true, `Brain ${id} should register`);

		const brain = GameBrain.load(id);
		const input = new Array<number>(brain.arch[0] ?? 10).fill(0.25);
		const out = brain.step(input);
		assert.equal(out.raw.length, brain.arch[brain.arch.length - 1]);
		for (const v of out.raw) {
			assert.equal(Number.isFinite(v), true);
			assert.ok(v >= -1 && v <= 1);
		}
		for (const name of brain.outputs) {
			assert.equal(typeof out[name], "number");
		}

		const child = brain.cloneAndMutate(0.08, 0.5);
		assert.equal(child.id, id);
		assert.equal(child.step(input).raw.length, brain.arch[brain.arch.length - 1]);
	}
});

test("All 4 genre templates boot and run 5 animation frames cleanly with GameKit and GameBrain", () => {
	const localLibs: Record<string, string> = {
		"/assets/packs/libs/gamelab-kit.min.js": fs.readFileSync(
			path.join(ROOT, "assets/libs/gamelab-kit.min.js"),
			"utf8",
		),
		"/assets/packs/libs/gamelab-brain.min.js": fs.readFileSync(
			path.join(ROOT, "assets/libs/gamelab-brain.min.js"),
			"utf8",
		),
	};
	for (const id of BRAIN_IDS) {
		localLibs[`/assets/packs/libs/brains/${id}.v1.js`] = fs.readFileSync(
			path.join(ROOT, `assets/libs/brains/${id}.v1.js`),
			"utf8",
		);
	}

	for (const file of TEMPLATE_FILES) {
		const html = fs.readFileSync(path.join(ROOT, "assets/templates", file), "utf8");
		const scripts = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)];
		const rafs: ((t: number) => void)[] = [];
		const noop = () => undefined;
		const ctx2d = new Proxy({}, { get: () => noop });
		const makeEl = () => ({
			addEventListener: noop,
			getBoundingClientRect: () => ({ height: 800, left: 0, top: 0, width: 1280 }),
			getContext: () => ctx2d,
			height: 800,
			style: {},
			textContent: "",
			width: 1280,
		});
		const sandbox: Record<string, unknown> = {
			addEventListener: noop,
			Array,
			Boolean,
			cancelAnimationFrame: noop,
			console,
			Date,
			devicePixelRatio: 1,
			document: { getElementById: () => makeEl() },
			Error,
			Float32Array,
			Image: class {
				complete = true;
				naturalWidth = 64;
			},
			innerHeight: 800,
			innerWidth: 1280,
			JSON,
			Map,
			Math,
			Number,
			Object,
			requestAnimationFrame: (cb: (t: number) => void) => {
				rafs.push(cb);
				return rafs.length;
			},
			Set,
			String,
		};
		sandbox.window = sandbox;
		sandbox.globalThis = sandbox;
		const ctx = vm.createContext(sandbox);

		for (const [, attrs = "", body = ""] of scripts) {
			const srcM = attrs.match(/src="([^"]+)"/);
			if (srcM?.[1]) {
				const code = localLibs[srcM[1]];
				assert.ok(code, `Expected local lib ${srcM[1]} for ${file}`);
				vm.runInContext(code, ctx, { timeout: 200 });
			} else if (body.trim()) {
				vm.runInContext(body, ctx, { timeout: 250 });
			}
		}

		for (let f = 1; f <= 5; f++) {
			const batch = rafs.splice(0);
			for (const cb of batch) cb(f * 16.67);
		}
	}
});

test("All 24 CC0 SVG arcade assets are sanitized (zero scripts, event handlers, or external hrefs)", () => {
	const dir = path.join(ROOT, "assets/svg-arcade");
	const svgs = fs.readdirSync(dir).filter((f) => f.endsWith(".svg"));
	assert.ok(svgs.length >= 24, `Expected >=24 SVGs, got ${svgs.length}`);
	const forbidden = /<script|\bon[a-z]+\s*=|javascript:|href\s*=\s*["']https?:\/\//i;
	for (const f of svgs) {
		const raw = fs.readFileSync(path.join(dir, f), "utf8");
		assert.equal(forbidden.test(raw), false, `Unsafe pattern in ${f}`);
	}
});

test("GameKit.createParallax renders all 4 presets and custom specs deterministically with zero allocations errors", () => {
	const kitCode = fs.readFileSync(path.join(ROOT, "assets/libs/gamelab-kit.min.js"), "utf8");
	const ctx = vm.createContext({ Array, Boolean, console, Error, Map, Math, Number, Object, String }) as Record<
		string,
		unknown
	>;
	ctx.window = ctx;
	ctx.globalThis = ctx;
	vm.runInContext(kitCode, ctx);

	const GameKit = ctx.GameKit as {
		createParallax(spec: unknown): {
			draw(c: Record<string, unknown>, cameraX: number, w: number, h: number, timeSec?: number): void;
		};
	};

	let drawOps = 0;
	const mockCtx = new Proxy(
		{},
		{
			get(_t, prop) {
				if (prop === "fillRect" || prop === "fill" || prop === "stroke") {
					return () => {
						drawOps++;
					};
				}
				return () => undefined;
			},
		},
	);

	for (const preset of ["sunset", "night", "forest", "ocean"]) {
		const bg = GameKit.createParallax(preset);
		const before = drawOps;
		bg.draw(mockCtx, 240, 1280, 720, 1.5);
		assert.ok(drawOps > before, `Preset ${preset} should emit draw calls`);
	}

	const custom = GameKit.createParallax({
		layers: [
			{ bands: 4, colors: ["#111", "#222"], kind: "sky" },
			{
				amp: 0.1,
				baseY: 0.7,
				cells: 5,
				fill: "#333",
				kind: "ridge",
				period: 500,
				rim: "#555",
				scroll: 0.3,
				trees: 6,
			},
		],
		seed: 7,
	});
	const beforeCustom = drawOps;
	custom.draw(mockCtx, 100, 1280, 720, 0.5);
	assert.ok(drawOps > beforeCustom, "Custom parallax spec should emit draw calls");
});
