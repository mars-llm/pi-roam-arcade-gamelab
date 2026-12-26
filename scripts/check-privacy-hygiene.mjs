#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Marsmensch <928334+Marsmensch@users.noreply.github.com>
// CI and pre-publish privacy and secret hygiene scanner for pi-roam-arcade-gamelab.

import fs from "node:fs";
import path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "..");
const IGNORE_DIRS = new Set([".git", "node_modules", "dist"]);
const BINARY_EXTS = new Set([".wasm", ".bin", ".png", ".jpg", ".jpeg", ".webp", ".mp3", ".ogg", ".wav", ".ico"]);

const FORBIDDEN = [
	{ name: "tailscale-fqdn", re: /\b[a-z0-9-]+\.tail[a-z0-9-]*\.ts\.net\b/i },
	{ name: "tailscale-cgnat-ip", re: /\b100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}\b/ },
	{ name: "rfc1918-lan-ip", re: /\b(?:10\.\d{1,3}|192\.168|172\.(?:1[6-9]|2\d|3[01]))\.\d{1,3}\.\d{1,3}\b/ },
	{ name: "local-macos-home", re: /\/Users\/[A-Za-z0-9._-]+(?=\/|\b)/ },
	{ name: "local-linux-home", re: /\/home\/[A-Za-z0-9._-]+(?=\/|\b)/ },
	{ name: "local-windows-home", re: /[A-Za-z]:\\Users\\[A-Za-z0-9._-]+/i },
	{ name: "private-key-block", re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/ },
	{ name: "google-api-key", re: /\bAIza[0-9A-Za-z_-]{35}\b/ },
	{ name: "github-token", re: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36}\b/ },
	{ name: "openai-key", re: /\bsk-(?:proj-)?[A-Za-z0-9]{20,}\b/ },
	{ name: "aws-access-key", re: /\bAKIA[0-9A-Z]{16}\b/ },
];

// Optional caller-supplied local blocklist via env var (comma-separated). Never commit real terms.
const extraEnv = (process.env.ARCADE_PRIVACY_EXTRA ?? "")
	.split(",")
	.map((s) => s.trim())
	.filter((s) => s.length >= 3);
for (let idx = 0; idx < extraEnv.length; idx++) {
	const term = extraEnv[idx];
	const esc = term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	FORBIDDEN.push({ name: `extra-blocklist-#${idx + 1}`, re: new RegExp(esc, "i") });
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
		const rel = path.relative(ROOT, full).replaceAll("\\", "/");
		if (rel === "scripts/check-privacy-hygiene.mjs") continue;
		for (const rule of FORBIDDEN) {
			if (rule.re.test(rel)) {
				findings.push(`${rel}:0: [${rule.name}] forbidden path segment`);
			}
		}
		const text = fs.readFileSync(full, "utf8");
		const lines = text.split("\n");
		for (let i = 0; i < lines.length; i++) {
			const line = lines[i];
			for (const rule of FORBIDDEN) {
				if (rule.re.test(line)) {
					findings.push(`${rel}:${i + 1}: [${rule.name}]`);
				}
			}
		}
	}
}

walk(ROOT);

if (findings.length > 0) {
	console.error("PRIVACY HYGIENE CHECK FAILED:");
	for (const f of findings) console.error(`  - ${f}`);
	process.exit(1);
}

console.log("PRIVACY HYGIENE CHECK PASSED (0 findings).");
