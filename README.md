# Arcade GameLab

Build, play, and upgrade 60 FPS HTML5 arcade games with an AI robot inside [Pi Roam](https://github.com/earendil-works/pi-roam).

<p align="center">
  <img src="assets/logo.svg" width="160" alt="Arcade GameLab" />
</p>

![CI](https://img.shields.io/github/actions/workflow/status/Marsmensch/pi-roam-arcade-gamelab/ci.yml?branch=main)
![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)
![Node >= 26.15.0](https://img.shields.io/badge/Node-%3E%3D26.15.0-339933.svg)
![Pi Roam >= 1.12.0](https://img.shields.io/badge/Pi%20Roam-%3E%3D1.12.0-6366f1.svg)

---

## For Humans

### Purpose

Arcade GameLab turns Pi Roam into a parent-supervised game studio for children. Children build playable HTML5 Canvas games by typing or speaking. Parents control daily quotas, overnight upgrades, privacy blocklists, and single-file offline HTML exports. All core features work without external sidecar servers.

### Prerequisites

- Node.js `>=26.15.0`
- Pi Roam `>=1.12.0`
- Chrome or Chromium (required only for `npm run test:page`)
- Optional: LLVM `clang` and `wasm-ld` (required only to recompile `pixel-forge/gamelab_pixel_forge.c`)

### Installation

```bash
npm install --ignore-scripts
npm run check
npm test
pi-roam plugin install . --yes
```

### Configuration

Copy `.env.example` to `.env` to set local test or hygiene overrides. Runtime settings (lab profiles, daily quotas, speech URLs, tokens, and optional asset sidecars) live inside Pi Roam SQLite (`ArcadeStore`) and Pi Roam `Secrets`.

### Startup and Usage

1. Open **Arcade GameLab** from Pi Home.
2. Create a lab with a robot name, child name, age, language (`en`, `de`, `es`, or `ja`), and visual theme (`auto`, `cyber`, `celestial`, `classic`, `forest`, or `ocean`).
3. Open the Child Screen (`~child`). Typing works immediately with no speech server.
4. Click **Surprise Me!** to generate an original game concept from observed player tastes.
5. Toggle **Night Extra** or **Night Upgrade** on any game card to queue one overnight feature upgrade. Keep or revert the upgrade the next day.
6. Open **Arcade Studio** (`~studio`) from the lab list or parent bar to manage quotas, upgrades, model routing, privacy blocklists, and HTML audits.

### Built-In Features vs. Optional Add-Ons

| Capability | Built-In (Zero Sidecars) | Optional Add-On |
| --- | --- | --- |
| **Kid and Parent Views** | Three-zone KidView (6 themes), ParentView, in-app Studio (`~studio`), 4-language UI (`en`, `de`, `es`, `ja`) | None |
| **Typing and Voice** | Typing-first mode (`speechUrl = ""`) | Connect `sts-server` in **Speech service** for hands-free voice and pre-cached reaction audio |
| **Pixel Art and Sprites** | Embedded C/WASM Pixel Forge (`118.7 KiB` WASM + QAT-INT4 weights) with SQLite cache and zero-fetch browser runtime | Set `sidecars.assetApiUrl` and `sidecars.assetBaseUrl` in Studio for an external asset catalog |
| **Pre-Flight Validator** | V8 syntax parser, O(N) TDZ analyzer, unclosed-`<script>` guard, sprite-slicing check, 60 FPS and privacy auditor | None |
| **Offline Export** | Single-file HTML export with inlined assets, Pixel Forge runtime, ephemeral storage shim, strict CSP, and Download button | None |
| **Schedulers** | Disabled by default (`overnightEnabled = false`, `dailyResetEnabled = false`) | Enable in **Pipeline & Safety** with an IANA timezone |

### Examples

- **Zero-sidecar setup**: Leave `speechUrl` and `sidecars` blank. Kids type ideas and generate sprites with WASM Pixel Forge.
- **Offline game sharing**: Open **Games** in ParentView and click **Export offline HTML**. The exporter strips metadata, scans for child names and private hosts, and bundles a standalone `.html` file.
- **Rebuild WASM Pixel Forge**: Run `./scripts/build-wasm.sh` (it compiles the C99 kernel and regenerates `pixel-forge-data.ts`).

### Roles and Permissions

| Role | `Studio` | `Robot` (Lab) | `Speech` |
| --- | --- | --- | --- |
| **Viewer** | Read accessible labs, quotas, upgrades, preferences, HTML audit, and export preview | Read profile and games, play and open/close games (`show`), report errors, join voice stream | Read speech URL and token status |
| **Participant** | Trigger `Surprise Me`, toggle `Auto-Improve`, keep/revert upgrades, record ideas/preferences/audits, report lab errors (scoped to labs with `participate` on `Robot`), forge sprites, and propose upgrades (requires `build` on `Robot`) | Play and interact in the lab (`participate`); save, edit, and undo games (`build` for robot agents and editors) | Read speech URL and token status |
| **Editor** | Grant `+1` bonus slot, run overnight upgrades, apply model routing, reset lab context, and clear lab alerts (scoped to labs with `configure` on `Robot`) | Rename, hide, and delete games; configure lab settings; use ParentView and offline export | Read speech URL and token status |
| **Admin** | All Editor permissions, plus update Studio settings, delete ideas, and read root Studio streams | All Editor permissions, plus member and role management | Configure speech URL, token, and voice previews |

### License and Credits

- Owned code, docs, graphics, and Pixel Forge assets: [LICENSE](LICENSE) (MIT, Copyright (c) 2026 Marsmensch).
- Third-party components and attributions: [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
- Security policy and disclosure process: [SECURITY.md](SECURITY.md).
- Contribution rules: [CONTRIBUTING.md](CONTRIBUTING.md).
- Release history: [CHANGELOG.md](CHANGELOG.md).

---

## For Coding Agents

### Repository Purpose

Standalone Pi Roam plugin (`arcade.gamelab`) providing multi-lab HTML5 game creation, pre-flight V8/TDZ validation, embedded WASM Pixel Forge, optional real-time voice, and privacy-vetted offline HTML export.

### Directory Tree

```text
pi-roam-arcade-gamelab/
├── assets/               # Release SVG logo (assets/logo.svg)
├── pixel-forge/          # C99 SIMD128 kernel, QAT-INT4 weights, MODEL_CARD.md
├── scripts/              # build-wasm.sh, build-pixel-forge.mjs, check-privacy-hygiene.mjs
├── server/               # Server handlers: things-lab, thing-studio, http-routes, http-utils, automation, external-assets
├── store/                # Chord SQLite schema (12 tables), mappers, robots-games, studio mutations
├── test/                 # Unit, server, worker, audit, i18n, validator, voice, and Pixel Forge tests
│   └── page/             # Real-Chromium Pi Roam 1.12 openPage browser tests
├── voice/                # Client VoiceEngine, barge-in detector, PCM playback, instant reaction cache, TTS text helpers
├── contract.ts           # Shared Chord schemas, ticks, and constants
├── plugin.ts             # Pi Roam plugin definition
├── server.ts             # Server facet entry point
├── store.ts              # Persistent SQLite store entry point
├── web.tsx               # Web UI facet entry point (+ *.tsx views and *.module.css)
└── worker.ts             # Agent tools (22 tools across lab, robot, speech, studio) and prompt builders
```

### Architecture Summary

```mermaid
flowchart LR
  UI["Web Facet (web.tsx)\nLabList · KidView · ParentView · StudioView"] <--> Server["Server Facet (server.ts)\nRobotKind · StudioKind · SpeechKind · HTTP/WS Routes"]
  Worker["Worker Facet (worker.ts)\n22 Agent Tools · Prompt Sections"] <--> Server
  Server <--> SQLite["ArcadeStore (SQLite, 12 Tables)\nGames · Quotas · Preferences · Upgrades · Forged Cache"]
  Server -. "Optional" .-> Sidecars["Optional Sidecars\nsts-server (Voice) · External Asset Catalog"]
```

- **Entry points**: `plugin.ts` (manifest contract), `server.ts` (server facet), `store.ts` (SQLite store), `web.tsx` (React UI facet), `worker.ts` (agent tools).
- **Data flow**: UI and worker tools call Chord things (`RobotKind`, `StudioKind`, `SpeechKind`). Server handlers enforce permissions and V8/TDZ validation before writing to SQLite (`ArcadeStore`). `GameFrame` loads games from `/x/arcade.gamelab/game/:workspace/:robot/:game` inside an opaque-origin sandboxed iframe.
- **External interfaces**: Optional `sts-server` WebSocket bridge (`/x/arcade.gamelab/voice/...`), optional asset catalog HTTP API (`sidecars.assetApiUrl`), public Pixel Forge routes (`/x/arcade.gamelab/forge/*`), and dynamic PWA manifest (`/x/arcade.gamelab/manifest/:workspace/:robot`).

### Setup, Lint, and Test Commands

```bash
npm install --ignore-scripts
npm run format           # Format code with Biome
npm run check            # TypeScript + Biome (zero warnings) + pi-roam plugin check
npm run check:privacy    # Scan tracked files for private hosts, IPs, paths, and secrets
npm run check:licenses   # Audit production dependency licenses
npm test                 # Run unit, server, worker, audit, voice, and Pixel Forge tests
npm run test:page        # Run real-Chromium Pi Roam 1.12 openPage browser tests
./scripts/build-wasm.sh  # Rebuild pixel-forge/*.wasm and regenerate pixel-forge-data.ts
```

### Environment Variables

| Variable | Required | Purpose |
| --- | --- | --- |
| `ARCADE_PRIVACY_EXTRA` | No | Comma-separated extra private terms (min 3 chars) blocked by `npm run check:privacy` |
| `CHROMIUM_BIN` | No | Override Chrome or Chromium binary path for `npm run test:page` |
| `PI_ROAM_BROWSER_TESTS` | No | Set to `1` to run real-Chromium `openPage` tests (set automatically by `npm run test:page`) |

### Conventions

- Write all documentation, templates, code, and comments in English using ASD-STE100 style.
- Keep functions small, typed, and free of Biome warnings.
- Keep runtime UI localization bundles (`messages.ts`, `voice/instant-phrases.ts`, `voice/speech-text.ts`) in 100% parity across `en`, `de`, `es`, and `ja`.
- Separate synthetic test fixtures from real user data. Never commit personal names, live UUIDs, or private hosts.

### Boundaries and Restricted Zones

- Do not hand-edit `pixel-forge-data.ts`. Regenerate it with `npm run build:forge`.
- Do not change the 12-table SQLite schema in `store/schema.ts` without an explicit migration plan.
- Do not weaken CSP headers, socket-level SSRF checks (`server/http-utils.ts`), cross-lab authorization (`server/thing-studio.ts`), V8/TDZ validation, or privacy export filters.
- Never commit `.env`, secrets, build artifacts, or external asset packs.
- Never run destructive Git commands without explicit user approval.
- Edit `LICENSE` or `THIRD_PARTY_NOTICES.md` only with verified upstream source proof.
