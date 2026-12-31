# Changelog

This file records notable changes to Arcade GameLab (`arcade.gamelab`).

## [Unreleased]

### Added

- Creation-time anti-softlock and kid-fairness pre-flight gate (`server-validator.ts`, `audit.ts`, `worker.ts`) checking finite-ammo refills, responsive floor math, combat invulnerability frames, bounded particle/projectile arrays, and `GameKit.drawActor` double-flip prevention.
- Audit-driven self-healing Overnight Auto-Improve (`server/automation.ts`) that runs `analyzeGameHtml` and checks recorded runtime errors before dispatching upgrades so detected issues are fixed first.
- Native 4x4 animated character sheet (`*-sheet-4x4.png`) dimension probing and bounded 5-minute `HEAD` verification caching in `server/external-assets.ts`.

### Fixed

- Frontend UX, accessibility, and 4-language i18n polish: clear stale build cards when robot replies begin, add explicit Save action on secret token inputs, wire `moreAfter` pagination and non-overlapping card actions in `ParentView`, replace `ignoringPopRef` with monotonic history guard IDs, keep `GameFrame` loading overlay visible until `iframe.onLoad` with localized timeout errors, add focus trapping and modal roles on kid dialogs, fix EN/DE/ES singular pluralization and JA Night Extra copy, switch infinite CSS animations to composited transforms, and remove 20 unused i18n entries.
- Pixel Forge hardening (`pixel-forge.ts`, `scripts/build-pixel-forge.mjs`, `scripts/build-wasm.sh`): include algorithm revision and palette hash in `FORGE_CACHE_VERSION`, freeze Mode 3 `PALETTES`, guard `MAT`/`ACT`/`PALETTES` with `Object.hasOwn`, cap Mode 3 action lists, normalize hex-string custom palettes, enforce WASM weight minimum byte lengths, bound PNG inflate output to exact scanline size, and fix 16-bit `tRNS` color-key comparison.
- Packaging, CI, and documentation: exclude `assets/screenshots/` from npm package `files`, pin `gitleaks` SHA-256 verification in CI, align `THIRD_PARTY_NOTICES.md` with `LICENSE` and bundled asset licenses, exclude `.env*`/`.state`/`coverage` in `test/page/plugin-copy.ts`, and update `README.md` and `CONTRIBUTING.md`.

## [0.1.0] - 2026-12-26

### Added

- Standalone Pi Roam `1.12.0` plugin (`arcade.gamelab`) supporting multiple labs in one Chord SQLite store (`ArcadeStore`, 14 tables) with per-lab role authorization.
- Four-language lab-scoped runtime UI (`en`, `de`, `es`, `ja`) with 100% key parity across KidView, ParentView, Arcade Studio (`~studio`), alerts, and voice helpers.
- Pre-flight V8 syntax check, O(N) unclosed-`<script>` and TDZ analyzer, sprite-slicing check, and ephemeral in-memory storage shim for sandboxed games.
- Embedded C99/WASM SIMD128 + QAT-INT4 Pixel Forge (`16x16` default and `24x24` hero/boss sprites and tileable autotiles) served over plugin HTTP routes with a bounded SQLite cache and hash-versioned keys.
- Age-adaptive three-zone KidView (`young` <= 9, `tween` 10-12, `teen` >= 13), six themes, quiet typing mode, accessible dialogs with keyboard focus traps, and signed per-lab PWA manifest.
- Surprise Me generator, preference learning store, and one-shot overnight Auto-Improve with atomic run claims, full pre-upgrade snapshots (`upgrade-snapshots`), Try First, Keep, and edit-safe offline Revert.
- Configurable daily new-game quotas, parent `+1` bonus slots, live provider error alerts (`402`/`429`/`503`), and socket-level IPv4/IPv6 SSRF validation for optional sidecars.
- Native TypeScript privacy-vetted offline HTML export with automatic sibling-safe child-name blocklist merging, JS/CSS/base64 escape decoding, concurrency cap, and 60 FPS static auditing.
- Optional real-time voice bridge (`sts-server`) with typing-first fallback, instant reaction cache, 2nd-order Butterworth 16 kHz resampler, cross-rate acoustic barge-in detector, and configurable TTS pronunciation dictionary.
- Autonomous self-learning CI privacy scanner (`scripts/check-privacy-hygiene.mjs`) that reads live local Pi Roam SQLite stores without hardcoding or echoing personal names.
