#!/usr/bin/env node
/**
 * Trains 4 dedicated Tiny Game Brains (2-layer MLPs) via Evolution Strategies
 * in fast deterministic 2D physics environments and exports quantized .v1.js bundles
 * compatible with `connect-src 'none'` CSP.
 */
import fs from "node:fs";
import path from "node:path";

const OUT_DIR = path.resolve("scripts/brains/dist");
fs.mkdirSync(OUT_DIR, { recursive: true });

// Deterministic PRNG (Mulberry32)
function makeRng(seed) {
	let a = seed >>> 0;
	return () => {
		a = (a + 0x6d2b79f5) >>> 0;
		let t = Math.imul(a ^ (a >>> 15), 1 | a);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

function randn(rng) {
	return (rng() + rng() + rng() + rng() - 2) * 1.2247;
}

function paramCount(arch) {
	let n = 0;
	for (let i = 0; i < arch.length - 1; i++) n += arch[i] * arch[i + 1] + arch[i + 1];
	return n;
}

function forward(arch, w, input, bufA, bufB) {
	let src = bufA;
	let dst = bufB;
	for (let i = 0; i < arch[0]; i++) {
		const v = input[i];
		src[i] = v > 1 ? 1 : v < -1 ? -1 : v;
	}
	let off = 0;
	for (let l = 0; l < arch.length - 1; l++) {
		const prev = arch[l];
		const next = arch[l + 1];
		for (let j = 0; j < next; j++) {
			let sum = w[off + prev * next + j];
			const row = off + j * prev;
			for (let i = 0; i < prev; i++) sum += src[i] * w[row + i];
			dst[j] = Math.tanh(sum);
		}
		off += prev * next + next;
		const tmp = src;
		src = dst;
		dst = tmp;
	}
	return src;
}

function trainES({ id, arch, inputs, outputs, evalFn, generations = 90, popSize = 48, sigma = 0.25, seed = 42 }) {
	const rng = makeRng(seed);
	const nParams = paramCount(arch);
	const maxL = Math.max(...arch);
	const bufA = new Float32Array(maxL);
	const bufB = new Float32Array(maxL);

	let bestW = new Float32Array(nParams);
	for (let i = 0; i < nParams; i++) bestW[i] = randn(rng) * 0.35;
	let bestFit = evalFn((inp) => forward(arch, bestW, inp, bufA, bufB), makeRng(seed + 999));
	const startFit = bestFit;

	const elites = Math.max(6, Math.floor(popSize * 0.2));
	for (let gen = 0; gen < generations; gen++) {
		const curSigma = sigma * (1 - 0.65 * (gen / generations));
		const pop = [];
		// Keep best
		pop.push({ w: bestW, fit: evalFn((inp) => forward(arch, bestW, inp, bufA, bufB), makeRng(seed + gen * 31)) });
		for (let k = 1; k < popSize; k++) {
			const cand = new Float32Array(nParams);
			for (let i = 0; i < nParams; i++) cand[i] = bestW[i] + randn(rng) * curSigma;
			const fit = evalFn((inp) => forward(arch, cand, inp, bufA, bufB), makeRng(seed + gen * 31));
			pop.push({ w: cand, fit });
		}
		pop.sort((a, b) => b.fit - a.fit);
		// Weighted recombination of top elites
		const nextW = new Float32Array(nParams);
		let wSum = 0;
		for (let e = 0; e < elites; e++) {
			const weight = elites - e;
			wSum += weight;
			const ew = pop[e].w;
			for (let i = 0; i < nParams; i++) nextW[i] += ew[i] * weight;
		}
		for (let i = 0; i < nParams; i++) nextW[i] /= wSum;
		const meanFit = evalFn((inp) => forward(arch, nextW, inp, bufA, bufB), makeRng(seed + gen * 31 + 7));
		if (meanFit >= pop[0].fit) {
			bestW = nextW;
			bestFit = meanFit;
		} else {
			bestW = pop[0].w;
			bestFit = pop[0].fit;
		}
	}

	// Final held-out evaluation on fresh seeds
	let heldOut = 0;
	for (let ep = 0; ep < 8; ep++) {
		heldOut += evalFn((inp) => forward(arch, bestW, inp, bufA, bufB), makeRng(seed + 50000 + ep * 13));
	}
	heldOut /= 8;

	// Quantize to Int8 [-127, 127] for tiny bundle size
	let maxAbs = 0.0001;
	for (let i = 0; i < nParams; i++) maxAbs = Math.max(maxAbs, Math.abs(bestW[i]));
	const scale = maxAbs / 127;
	const q = Array.from(bestW, (v) => Math.max(-127, Math.min(127, Math.round(v / scale))));

	const spec = {
		id,
		version: 1,
		arch,
		inputs,
		outputs,
		scale: Number(scale.toFixed(6)),
		q,
		meta: {
			params: nParams,
			startFitness: Math.round(startFit * 100) / 100,
			finalFitness: Math.round(heldOut * 100) / 100,
		},
	};

	const jsCode =
		`/*! GameLab Brain: ${id} v1 | ${nParams} params | CC0 */\n` +
		`(function(r){r.GAMELAB_BRAINS=r.GAMELAB_BRAINS||{};r.GAMELAB_BRAINS[${JSON.stringify(id)}]=${JSON.stringify(spec)};` +
		`if(r.GameBrain&&r.GameBrain.register)r.GameBrain.register(r.GAMELAB_BRAINS[${JSON.stringify(id)}]);})(typeof globalThis!=="undefined"?globalThis:window);\n`;

	const outPath = path.join(OUT_DIR, `${id}.v1.js`);
	fs.writeFileSync(outPath, jsCode);
	console.log(
		`[TRAINED] ${id}: arch=${arch.join("-")} params=${nParams} size=${(jsCode.length / 1024).toFixed(1)}KB ` +
			`fitness ${spec.meta.startFitness} -> ${spec.meta.finalFitness}`,
	);
	return spec;
}

// =========================================================================
// 1. PLATFORMER CHASER: pursues target across platforms & jumps over gaps
// =========================================================================
function evalPlatformerChaser(policy, rng) {
	// Platforms: [x1, x2, y]
	const plats = [
		[0, 260, 300],
		[330, 620, 300],
		[690, 960, 300],
		[180, 420, 210],
		[520, 780, 190],
	];
	let total = 0;
	for (let ep = 0; ep < 4; ep++) {
		let x = 80 + rng() * 140;
		let y = 270;
		let vx = 0;
		let vy = 0;
		let onGround = false;
		let tx = 400 + rng() * 480;
		let ty = ep % 2 === 0 ? 270 : 160;
		let tvx = (rng() - 0.5) * 2.5;
		let dashCd = 0;

		const hasGroundAt = (px, py) => plats.some(([a, b, py0]) => px >= a && px <= b && Math.abs(py - py0) <= 18);

		for (let t = 0; t < 180; t++) {
			// Move target gently
			tx += tvx;
			if (tx < 60 || tx > 900) tvx = -tvx;

			const dx = (tx - x) / 400;
			const dy = (ty - y) / 200;
			const dir = vx >= 0 ? 1 : -1;
			const groundAhead = hasGroundAt(x + dir * 32, y + 30) ? 1 : -1;
			const groundLeft = hasGroundAt(x - 32, y + 30) ? 1 : -1;
			const groundRight = hasGroundAt(x + 32, y + 30) ? 1 : -1;
			const platAbove = plats.some(([a, b, py0]) => x >= a - 40 && x <= b + 40 && py0 < y - 20 && py0 > y - 130)
				? 1
				: -1;

			const out = policy([
				dx,
				dy,
				vx / 6,
				vy / 12,
				onGround ? 1 : -1,
				groundAhead,
				groundLeft,
				groundRight,
				platAbove,
				dashCd > 0 ? -1 : 1,
			]);
			const moveX = out[0];
			const wantJump = out[1] > 0.25;
			const wantDash = out[2] > 0.5 && dashCd <= 0;

			vx = vx * 0.78 + moveX * 1.45;
			if (wantDash) {
				vx += (moveX >= 0 ? 1 : -1) * 4.5;
				dashCd = 35;
			}
			if (dashCd > 0) dashCd--;
			if (wantJump && onGround) {
				vy = -10.8;
				onGround = false;
			}
			vy = Math.min(12, vy + 0.55);
			const prevY = y;
			x = Math.max(10, Math.min(950, x + vx));
			y += vy;

			onGround = false;
			if (vy >= 0) {
				for (const [a, b, py0] of plats) {
					if (x >= a && x <= b && prevY + 30 <= py0 + 6 && y + 30 >= py0) {
						y = py0 - 30;
						vy = 0;
						onGround = true;
						break;
					}
				}
			}

			if (y > 380) {
				total -= 40;
				break;
			}
			const dist = Math.hypot(tx - x, ty - y);
			total += Math.max(0, 1 - dist / 500) * 0.6;
			if (dist < 38) {
				total += 25;
				tx = 80 + rng() * 820;
				ty = rng() > 0.5 ? 270 : 160;
			}
		}
	}
	return total / 4;
}

// =========================================================================
// 2. PLATFORMER COMPANION: follows player smoothly & grabs nearby coins
// =========================================================================
function evalPlatformerCompanion(policy, rng) {
	const plats = [
		[0, 300, 300],
		[360, 660, 300],
		[720, 960, 300],
		[220, 480, 215],
	];
	let total = 0;
	for (let ep = 0; ep < 4; ep++) {
		let x = 100;
		let y = 270;
		let vx = 0;
		let vy = 0;
		let onGround = false;
		let px = 160;
		let py = 270;
		let cx = 250 + rng() * 500;
		let cy = 260;

		const hasGroundAt = (qx, qy) => plats.some(([a, b, py0]) => qx >= a && qx <= b && Math.abs(qy - py0) <= 18);

		for (let t = 0; t < 180; t++) {
			// Player moves right then back
			px = 160 + Math.sin(t / 35) * 320 + 280;
			py = 270;

			const dpx = (px - x) / 400;
			const dpy = (py - y) / 200;
			const dcx = (cx - x) / 400;
			const dcy = (cy - y) / 200;
			const dir = vx >= 0 ? 1 : -1;
			const gAhead = hasGroundAt(x + dir * 32, y + 30) ? 1 : -1;
			const gLeft = hasGroundAt(x - 32, y + 30) ? 1 : -1;
			const gRight = hasGroundAt(x + 32, y + 30) ? 1 : -1;

			const out = policy([dpx, dpy, dcx, dcy, vx / 6, vy / 12, onGround ? 1 : -1, gAhead, gLeft, gRight]);
			vx = vx * 0.8 + out[0] * 1.4;
			if (out[1] > 0.25 && onGround) {
				vy = -10.8;
				onGround = false;
			}
			vy = Math.min(12, vy + 0.55);
			const prevY = y;
			x = Math.max(10, Math.min(950, x + vx));
			y += vy;

			onGround = false;
			if (vy >= 0) {
				for (const [a, b, py0] of plats) {
					if (x >= a && x <= b && prevY + 30 <= py0 + 6 && y + 30 >= py0) {
						y = py0 - 30;
						vy = 0;
						onGround = true;
						break;
					}
				}
			}
			if (y > 380) {
				total -= 45;
				break;
			}
			// Stay in friendly orbit near player + collect coins
			const dp = Math.hypot(px - x, py - y);
			total += Math.max(0, 1 - dp / 450) * 0.65;
			const dc = Math.hypot(cx - x, cy - y);
			total += Math.max(0, 1 - dc / 450) * 0.35;
			if (dc < 38) {
				total += 25;
				cx = 80 + rng() * 800;
				cy = rng() > 0.4 ? 265 : 185;
			}
		}
	}
	return total / 4;
}

// =========================================================================
// 3. SCROLLER PILOT: dodges incoming obstacles via 7 raycasts & aims at targets
// =========================================================================
function evalScrollerPilot(policy, rng) {
	let total = 0;
	for (let ep = 0; ep < 4; ep++) {
		let y = 200;
		let vy = 0;
		const obs = [];
		for (let i = 0; i < 6; i++) {
			obs.push({ x: 320 + i * 160, y: 50 + rng() * 300, r: 22 + rng() * 14, spd: 4.5 + rng() * 2 });
		}
		let targetY = 200;
		let fireCd = 0;

		for (let t = 0; t < 200; t++) {
			if (t % 45 === 0) targetY = 60 + rng() * 280;
			// 7 vertical lane danger rays
			const rays = [];
			for (let r = -3; r <= 3; r++) {
				const ly = y + r * 42;
				let closest = 1;
				if (ly < 15 || ly > 385) closest = 0.05;
				for (const o of obs) {
					if (o.x > 80 && Math.abs(o.y - ly) < o.r + 22) {
						closest = Math.min(closest, (o.x - 80) / 400);
					}
				}
				rays.push(closest * 2 - 1);
			}
			const out = policy([...rays, (y - 200) / 200, vy / 8, (targetY - y) / 200]);
			const steerY = out[0];
			const boost = out[1] > 0.3 ? 1.35 : 1;
			const fire = out[2] > 0.3 && fireCd <= 0;
			if (fire) {
				fireCd = 12;
				if (Math.abs(targetY - y) < 35) total += 2.5;
			}
			if (fireCd > 0) fireCd--;

			vy = vy * 0.72 + steerY * 2.2 * boost;
			y = Math.max(20, Math.min(380, y + vy));

			let hit = false;
			for (const o of obs) {
				o.x -= o.spd;
				if (o.x < -30) {
					o.x = 760 + rng() * 120;
					o.y = 40 + rng() * 320;
				}
				if (Math.hypot(o.x - 100, o.y - y) < o.r + 16) hit = true;
			}
			if (hit) {
				total -= 30;
				break;
			}
			total += 0.5 + Math.max(0, 1 - Math.abs(targetY - y) / 200) * 0.25;
		}
	}
	return total / 4;
}

// =========================================================================
// 4. SIM CREATURE: seeks food, flees predators, manages energy
// =========================================================================
function evalSimCreature(policy, rng) {
	let total = 0;
	for (let ep = 0; ep < 4; ep++) {
		let x = 200,
			y = 200,
			ang = rng() * Math.PI * 2,
			energy = 1.0;
		const foods = Array.from({ length: 5 }, () => ({ x: 40 + rng() * 320, y: 40 + rng() * 320 }));
		const pred = { x: 40 + rng() * 320, y: 40 + rng() * 320, vx: 1.5, vy: 1.2 };

		for (let t = 0; t < 220; t++) {
			// Predator chases creature gently
			const pdx0 = x - pred.x,
				pdy0 = y - pred.y;
			const pd0 = Math.hypot(pdx0, pdy0) || 1;
			pred.x = Math.max(10, Math.min(390, pred.x + (pdx0 / pd0) * 1.45));
			pred.y = Math.max(10, Math.min(390, pred.y + (pdy0 / pd0) * 1.45));

			// Find nearest food
			let nf = foods[0],
				nd = Infinity;
			for (const f of foods) {
				const d = Math.hypot(f.x - x, f.y - y);
				if (d < nd) {
					nd = d;
					nf = f;
				}
			}
			const cos = Math.cos(-ang),
				sin = Math.sin(-ang);
			const rfx = (nf.x - x) * cos - (nf.y - y) * sin;
			const rfy = (nf.x - x) * sin + (nf.y - y) * cos;
			const rpx = (pred.x - x) * cos - (pred.y - y) * sin;
			const rpy = (pred.x - x) * sin + (pred.y - y) * cos;

			const wallDist = Math.min(x, 400 - x, y, 400 - y) / 200;
			const out = policy([
				energy * 2 - 1,
				rfx / 200,
				rfy / 200,
				Math.min(1, nd / 250) * 2 - 1,
				rpx / 200,
				rpy / 200,
				Math.min(1, pd0 / 250) * 2 - 1,
				wallDist * 2 - 1,
				Math.cos(ang),
				Math.sin(ang),
			]);

			ang += out[0] * 0.28;
			const speed = (out[1] * 0.5 + 0.5) * 3.4;
			x = Math.max(8, Math.min(392, x + Math.cos(ang) * speed));
			y = Math.max(8, Math.min(392, y + Math.sin(ang) * speed));
			energy -= 0.003 + speed * 0.0012;

			if (Math.hypot(pred.x - x, pred.y - y) < 18) {
				total -= 35;
				break;
			}
			if (Math.hypot(nf.x - x, nf.y - y) < 18) {
				energy = Math.min(1, energy + 0.45);
				total += 18;
				nf.x = 30 + rng() * 340;
				nf.y = 30 + rng() * 340;
			}
			if (energy <= 0) {
				total -= 15;
				break;
			}
			total += 0.2;
		}
	}
	return total / 4;
}

trainES({
	id: "platformer-chaser",
	arch: [10, 20, 3],
	inputs: ["dx", "dy", "vx", "vy", "onGround", "groundAhead", "groundLeft", "groundRight", "platAbove", "dashReady"],
	outputs: ["moveX", "jump", "dash"],
	evalFn: evalPlatformerChaser,
	generations: 80,
	popSize: 48,
	seed: 101,
});

trainES({
	id: "platformer-companion",
	arch: [10, 20, 3],
	inputs: [
		"dPlayerX",
		"dPlayerY",
		"dCoinX",
		"dCoinY",
		"vx",
		"vy",
		"onGround",
		"groundAhead",
		"groundLeft",
		"groundRight",
	],
	outputs: ["moveX", "jump", "assist"],
	evalFn: evalPlatformerCompanion,
	generations: 80,
	popSize: 48,
	seed: 202,
});

trainES({
	id: "scroller-pilot",
	arch: [10, 20, 3],
	inputs: ["rayM3", "rayM2", "rayM1", "ray0", "rayP1", "rayP2", "rayP3", "normY", "vy", "dTargetY"],
	outputs: ["steerY", "boost", "fire"],
	evalFn: evalScrollerPilot,
	generations: 80,
	popSize: 48,
	seed: 303,
});

trainES({
	id: "sim-creature",
	arch: [10, 18, 3],
	inputs: ["energy", "foodX", "foodY", "foodDist", "predX", "predY", "predDist", "wallDist", "cosAng", "sinAng"],
	outputs: ["turn", "speed", "action"],
	evalFn: evalSimCreature,
	generations: 80,
	popSize: 48,
	seed: 404,
});
