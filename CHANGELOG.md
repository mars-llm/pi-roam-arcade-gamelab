# Changelog

This file records notable changes to Arcade GameLab (`arcade.gamelab`).

## [0.1.0] - 2026-12-25

### Added

- Standalone Pi Roam `1.12.0` plugin (`arcade.gamelab`) supporting multiple labs in one Chord SQLite store (`ArcadeStore`) with per-lab role authorization.
- Four-language lab-scoped runtime UI (`en`, `de`, `es`, `ja`) with 100% key parity across KidView, ParentView, Arcade Studio (`~studio`), alerts, and voice helpers.
- Pre-flight V8 syntax check, unclosed-`<script>` check, O(N) TDZ analyzer, sprite-slicing check, and ephemeral in-memory storage shim for sandboxed games.
- Embedded C99/WASM SIMD128 + QAT-INT4 Pixel Forge (`16x16` default and `24x24` hero/boss sprites and tileable autotiles) served over plugin HTTP routes with a bounded SQLite cache.
- Age-adaptive three-zone KidView (`young` <= 9, `tween` 10-12, `teen` >= 13), six themes, quiet typing mode, accessible dialogs with keyboard focus traps, and dynamic PWA manifest with icons.
- Surprise Me generator, preference learning store, and one-shot overnight Auto-Improve with Try First, Keep, and atomic offline Revert.
- Configurable daily new-game quotas, parent `+1` bonus slots, live provider error alerts (`402`/`429`/`503`), and socket-level SSRF validation for optional sidecars.
- Native TypeScript privacy-vetted offline HTML export with automatic child-name blocklist merging and 60 FPS static HTML5 auditing.
- Optional real-time voice bridge (`sts-server`) with typing-first fallback, instant reaction cache, and configurable TTS pronunciation dictionary.
