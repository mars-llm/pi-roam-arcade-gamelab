#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Marsmensch <928334+Marsmensch@users.noreply.github.com>
// Autonomous, self-learning CI and pre-publish privacy and secret hygiene scanner for pi-roam-arcade-gamelab.
// Automatically learns private personal terms at runtime from:
//   1. Local Pi Roam SQLite stores (all Arcade GameLab child names, robot names, spoken names & Studio privacyBlocklist)
//   2. Local untracked blocklist files (.state/privacy-blocklist.txt, ~/.config/arcade-gamelab/privacy-blocklist.txt, or ARCADE_PRIVACY_BLOCKLIST_FILE)
//   3. Optional ARCADE_PRIVACY_EXTRA env var (comma-separated)
// Zero personal names are ever hardcoded in this script or echoed into stdout/stderr.

import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";

const require = createRequire(import.meta.url);
const ROOT = path.resolve(import.meta.dirname, "..");
const SCAN_ROOT = process.env.ARCADE_PRIVACY_SCAN_ROOT ? path.resolve(process.env.ARCADE_PRIVACY_SCAN_ROOT) : ROOT;
const IGNORE_DIRS = new Set([".git", "node_modules", "dist", ".state", "coverage"]);
const BINARY_EXTS = new Set([".wasm", ".bin", ".png", ".jpg", ".jpeg", ".webp", ".mp3", ".ogg", ".wav", ".ico"]);

// Public synthetic test fixtures & generic words that must never cause false positives when auto-learning.
const SAFE_GENERIC_TERMS = new Set([
	"robo",
	"bot",
	"robot",
	"pixel",
	"spark",
	"nova",
	"byte",
	"leaf",
	"ada",
	"milo",
	"sam",
	"alex",
	"player",
	"child",
	"kid",
	"kids",
	"admin",
	"owner",
	"user",
	"root",
	"ubuntu",
	"runner",
	"marsmensch",
]);

const FORBIDDEN = [
	{ name: "tailscale-fqdn", re: /[a-z0-9-]\.ts\.net\b/i },
	{ name: "tailscale-ipv6", re: /\bfd7a:115c:a1e0:/i },
	{ name: "tailscale-cgnat-ip", re: /\b100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}\b/ },
	{ name: "rfc1918-lan-ip", re: /\b(?:10\.\d{1,3}|192\.168|172\.(?:1[6-9]|2\d|3[01]))\.\d{1,3}\.\d{1,3}\b/ },
	{ name: "local-macos-home", re: /\/Users\/[A-Za-z0-9._-]+(?=\/|\b)/ },
	{ name: "local-linux-home", re: /\/home\/[A-Za-z0-9._-]+(?=\/|\b)/ },
	{ name: "local-windows-home", re: /[A-Za-z]:\\Users\\[A-Za-z0-9._-]+/i },
	{ name: "private-key-block", re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/ },
	{ name: "google-api-key", re: /\bAIza[0-9A-Za-z_-]{35}\b/ },
	{ name: "github-token", re: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36}\b/ },
	{ name: "anthropic-key", re: /\bsk-ant-[A-Za-z0-9_-]{20,}\b/ },
	{ name: "openai-key", re: /\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}\b/ },
	{ name: "aws-access-key", re: /\bAKIA[0-9A-Z]{16}\b/ },
];

const staticRuleCount = FORBIDDEN.length;
const dynamicTerms = new Set();

function normalizeForScan(value) {
	return value
		.replace(/(?:\p{Cf}|\u00ad|\u034f)/gu, "")
		.normalize("NFKC")
		.replace(/(?:\p{Cf}|\u00ad|\u034f)/gu, "");
}

function addDynamicTerm(raw) {
	if (typeof raw !== "string") return;
	const clean = normalizeForScan(raw.trim());
	if (clean.length < 3) return;
	if (SAFE_GENERIC_TERMS.has(clean.toLowerCase())) return;
	dynamicTerms.add(clean);
	if (!clean.includes(".")) {
		for (const part of clean.split(/[\s-]+/)) {
			if (part.length >= 3 && !SAFE_GENERIC_TERMS.has(part.toLowerCase())) {
				dynamicTerms.add(part);
			}
		}
	}
}

function loadTermsFromFile(filePath) {
	if (!filePath || !fs.existsSync(filePath)) return;
	try {
		const raw = fs.readFileSync(filePath, "utf8");
		for (const line of raw.split(/\r?\n/)) {
			const trimmed = line.trim();
			if (!trimmed || trimmed.startsWith("#")) continue;
			addDynamicTerm(trimmed);
		}
	} catch {}
}

function discoverPiRoamStoreDbs() {
	const out = [];
	const explicitRaw = process.env.ARCADE_PRIVACY_STORE_DB?.trim() ?? "";
	if (explicitRaw) {
		const configured = explicitRaw
			.split(path.delimiter)
			.map((p) => p.trim())
			.filter(Boolean);
		for (const p of configured) {
			if (!fs.existsSync(p)) {
				console.error("PRIVACY HYGIENE CHECK FAILED: Configured ARCADE_PRIVACY_STORE_DB does not exist.");
				process.exit(1);
			}
			out.push(p);
		}
		return { dbs: out, explicit: true };
	}
	const candidateRoots = [
		path.join(os.homedir(), ".local", "share", "pi", "pis"),
		path.join(os.homedir(), "Library", "Application Support", "pi", "pis"),
	];
	for (const pisDir of candidateRoots) {
		if (!fs.existsSync(pisDir)) continue;
		try {
			for (const entry of fs.readdirSync(pisDir, { withFileTypes: true })) {
				if (!entry.isDirectory()) continue;
				for (const rel of [path.join("server", "store.sqlite"), "store.sqlite"]) {
					const dbPath = path.join(pisDir, entry.name, rel);
					if (fs.existsSync(dbPath)) out.push(dbPath);
				}
			}
		} catch {}
	}
	return { dbs: out, explicit: false };
}

function loadTermsFromPiRoamStores() {
	const { dbs, explicit } = discoverPiRoamStoreDbs();
	if (dbs.length === 0) return;
	let DatabaseSync;
	try {
		({ DatabaseSync } = require("node:sqlite"));
	} catch {
		if (explicit) {
			console.error("PRIVACY HYGIENE CHECK FAILED: node:sqlite is unavailable to read ARCADE_PRIVACY_STORE_DB.");
			process.exit(1);
		}
		return;
	}
	const SAFE_SQL_IDENT_RE = /^[A-Za-z0-9._:-]+$/;
	for (const dbPath of dbs) {
		let db;
		try {
			db = new DatabaseSync(dbPath, { readOnly: true });
			const tables = db
				.prepare("SELECT name FROM sqlite_master WHERE type='table'")
				.all()
				.map((r) => String(r.name));
			// Inspect current (`arcade.gamelab`) AND any legacy (`demo.gamelab` / prior lab plugin) robots & studios tables.
			for (const tableName of tables) {
				if (!SAFE_SQL_IDENT_RE.test(tableName)) continue;
				if (/:[A-Za-z0-9._-]+\.robots$/.test(tableName)) {
					try {
						for (const row of db.prepare(`SELECT settings FROM "${tableName}"`).all()) {
							try {
								const s = JSON.parse(String(row.settings));
								addDynamicTerm(s?.child);
								addDynamicTerm(s?.robot);
								addDynamicTerm(s?.spokenRobotName);
							} catch {}
						}
					} catch {}
				} else if (/:[A-Za-z0-9._-]+\.studios$/.test(tableName)) {
					try {
						for (const row of db.prepare(`SELECT settings FROM "${tableName}"`).all()) {
							try {
								const s = JSON.parse(String(row.settings));
								if (Array.isArray(s?.privacyBlocklist)) {
									for (const term of s.privacyBlocklist) addDynamicTerm(term);
								}
							} catch {}
						}
					} catch {}
				}
			}
		} catch {
			if (explicit) {
				console.error("PRIVACY HYGIENE CHECK FAILED: Configured ARCADE_PRIVACY_STORE_DB could not be opened.");
				process.exit(1);
			}
			// Ignore unreadable or non-Pi-Roam auto-discovered SQLite files cleanly.
		} finally {
			try {
				db?.close();
			} catch {}
		}
	}
}

// 1. Self-learn from live local Pi Roam SQLite stores (zero manual config required!)
loadTermsFromPiRoamStores();

// 2. Load local untracked private blocklist files (never committed)
loadTermsFromFile(process.env.ARCADE_PRIVACY_BLOCKLIST_FILE);
loadTermsFromFile(path.join(ROOT, ".state", "privacy-blocklist.txt"));
loadTermsFromFile(path.join(os.homedir(), ".config", "arcade-gamelab", "privacy-blocklist.txt"));

// 3. Optional caller-supplied env var (comma-separated, never committed)
for (const term of (process.env.ARCADE_PRIVACY_EXTRA ?? "").split(",")) {
	addDynamicTerm(term);
}

let dynIdx = 0;
for (const term of dynamicTerms) {
	dynIdx++;
	const esc = term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	if (term.length >= 6) {
		// Longer distinctive terms (>= 6 chars) match even inside all-lowercase compounds (`secrettownworld`).
		FORBIDDEN.push({
			name: `learned-privacy-term-#${dynIdx}`,
			re: new RegExp(esc, "iu"),
		});
	} else {
		// Word/possessive/digit boundaries + CamelCase boundaries (`NameGame`, `SuperName`, `Name2026`) without
		// false-positiving on short English/HTML substrings like `<strong>` or `CHANGELOG`.
		FORBIDDEN.push({
			name: `learned-privacy-term-#${dynIdx}`,
			re: new RegExp(`(?<![\\p{L}\\p{N}])${esc}(?:['’]?s|\\d+)?(?![\\p{L}\\p{N}])`, "iu"),
		});
		if (term[0].toUpperCase() !== term[0].toLowerCase()) {
			const capEsc = `${term[0].toUpperCase()}${term.slice(1).toLowerCase()}`.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
			FORBIDDEN.push({
				name: `learned-privacy-term-#${dynIdx}`,
				re: new RegExp(
					`(?:(?<![\\p{L}])|(?<=[\\p{Ll}]))${capEsc}(?:['’]?s|\\d+)?(?:(?![\\p{L}])|(?=[\\p{Lu}]))`,
					"u",
				),
			});
		}
	}
}

const findings = [];

function walk(dir) {
	for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
		if (IGNORE_DIRS.has(entry.name)) continue;
		const full = path.join(dir, entry.name);
		if (entry.isDirectory()) {
			walk(full);
			continue;
		}
		if (BINARY_EXTS.has(path.extname(entry.name).toLowerCase())) continue;
		const rel = path.relative(SCAN_ROOT, full).replaceAll("\\", "/");
		if (rel === "scripts/check-privacy-hygiene.mjs") continue;
		const relNorm = normalizeForScan(rel);
		for (const rule of FORBIDDEN) {
			if (rule.re.test(relNorm)) {
				findings.push(`${rel}:0: [${rule.name}] forbidden path segment`);
			}
		}
		const text = fs.readFileSync(full, "utf8");
		const lines = text.split("\n");
		for (let i = 0; i < lines.length; i++) {
			const lineNorm = normalizeForScan(lines[i]);
			for (const rule of FORBIDDEN) {
				if (rule.re.test(lineNorm)) {
					findings.push(`${rel}:${i + 1}: [${rule.name}]`);
				}
			}
		}
	}
}

walk(SCAN_ROOT);

if (findings.length > 0) {
	console.error("PRIVACY HYGIENE CHECK FAILED:");
	for (const f of findings) console.error(`  - ${f}`);
	process.exit(1);
}

console.log(
	`PRIVACY HYGIENE CHECK PASSED (0 findings; ${staticRuleCount} static + ${dynamicTerms.size} learned terms).`,
);
