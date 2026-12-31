// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Marsmensch <928334+Marsmensch@users.noreply.github.com>
// Helper for Pi Roam 1.12 `openPage` browser tests: stages a clean copy of the plugin sources (without `node_modules`,
// `.git`, or `test/`) in a temporary directory so Chord's bundler resolves `@earendil-works/pi-roam/v1/*` cleanly.

import { cp, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";

const PLUGIN_ROOT = resolve(import.meta.dirname, "../..");
const SKIP = new Set(["node_modules", ".git", "test", "dist", ".state", "coverage", ".env"]);

export async function stageCleanPluginCopy(): Promise<{ readonly dir: string; readonly cleanup: () => Promise<void> }> {
	const dir = await mkdtemp(join(tmpdir(), "arcade-gamelab-page-test-"));
	await cp(PLUGIN_ROOT, dir, {
		recursive: true,
		filter: (src) => {
			if (src === PLUGIN_ROOT) return true;
			const name = basename(src);
			return !SKIP.has(name) && !name.startsWith(".env.");
		},
	});
	return {
		dir,
		cleanup: () => rm(dir, { recursive: true, force: true }),
	};
}
