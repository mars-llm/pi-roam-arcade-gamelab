# Arcade GameLab

Build, play, and upgrade 60 FPS HTML5 arcade games with an AI robot inside [Pi Roam](https://github.com/earendil-works/pi-roam).

<p align="center">
  <img src="assets/logo.svg" width="160" alt="Arcade GameLab" />
</p>

<p align="center">
  <a href="https://github.com/mars-llm/pi-roam-arcade-gamelab/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/mars-llm/pi-roam-arcade-gamelab/ci.yml?branch=main" alt="CI" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-blue.svg" alt="License: MIT" /></a>
  <img src="https://img.shields.io/badge/Node-%3E%3D26.15.1-339933.svg" alt="Node >= 26.15.1" />
  <img src="https://img.shields.io/badge/Pi%20Roam-%3E%3D1.12.0-6366f1.svg" alt="Pi Roam >= 1.12.0" />
</p>

---

## Interface Showcase

All screenshots below use synthetic example profiles (`Ada` / `Byte` and `Milo` / `Nova`) captured on a clean Pi Roam `1.12.0` instance with zero external sidecars.

### FIG. 01 — Kid View, Daily Quota, Surprise Me!, and Overnight Upgrade Banner

![Kid View with Cyber Arcade theme, Surprise Me button, overnight Rainbow Magnet upgrade banner, and game shelf](assets/screenshots/01-kid-view.png)

*Ada opens her Cyber Arcade screen (`~child`). She sees her daily game counter (`2 left`), the **Surprise me!** generator, a typing bar for Byte, a morning upgrade banner for **Star Hopper** (`Try first`, `Awesome! Keep it`, `Change back`), and her game shelf with **Robo Rally** armed for tonight (`Night Extra ON`).*

### FIG. 02 — Sandboxed 60 FPS HTML5 Game Player

![Live Star Hopper HTML5 Canvas game inside an opaque sandboxed iframe](assets/screenshots/02-live-game.png)

*Clicking **Try first** launches **Star Hopper** inside an opaque-origin sandboxed iframe. Floating `← Byte` and reload controls stay clear of the game HUD, while pre-flight V8 and temporal dead zone (TDZ) checks block broken builds before they reach the screen.*

### FIG. 03 — Parent View, Taste Insights, and Single-File Offline Export

![Parent View showing Overnight Auto-Improve summary, daily quota bonus button, learned likes and avoids, active screen status, and game cards](assets/screenshots/03-parent-view.png)

*Parents monitor each lab from `~games`. The top insights bar summarizes overnight runs, daily quota usage (`1/3`) with a one-click `+1 game today` bonus, learned likes and dislikes, and the game currently on screen. Each game card supports rename, undo, hide, delete, and privacy-vetted offline HTML export.*

### FIG. 04 — Multi-Lab Arcade Studio

![Arcade Studio showing Ada and Milo lab cards with distinct themes, game counts, armed overnight counts, learned tastes, and 4-language switcher](assets/screenshots/04-arcade-studio.png)

*Arcade Studio (`~studio`) manages all labs from one screen: per-lab themes (`Cyber Arcade`, `Celestial Glow`), game and overnight counters, learned player tastes, global pipeline limits, HTML audits, and instant `EN / DE / ES / 日本語` switching.*

---

## For Humans

### Why Arcade GameLab Exists

Children love inventing games, but raw chat prompts break easily: missing assets, JavaScript syntax errors, uncapped API spend, and unguarded HTML exports turn play sessions into debugging sessions.

Arcade GameLab solves this inside [Pi Roam](https://github.com/earendil-works/pi-roam) as a standalone plugin (`arcade.gamelab`):

- **Works out of the box with zero sidecars.** Typing, 60 FPS Canvas games, embedded WebAssembly (WASM) pixel-art generation, daily quotas, overnight upgrades, and offline HTML export all run locally inside Pi Roam.
- **Protects game quality before saving.** Every generated HTML file passes a V8 syntax parse, an O(N) TDZ reference check, an unclosed-`<script>` check, sprite-slicing and double-flip checks, an anti-softlock and kid-fairness gate (ammo refills, invulnerability frames, responsive floor, bounded particles), and a 60 FPS/privacy audit before it saves.
- **Self-heals and upgrades overnight.** One-shot Overnight Auto-Improve audits each armed game for runtime errors and fairness findings first, fixes detected issues at the root, then adds one taste-matched feature with a full SQLite pre-upgrade snapshot.
- **Learns what each child enjoys.** When a child keeps or reverts an overnight upgrade, the plugin updates per-lab taste tags (`double-jump`, `rainbow-magnet`, `boss-rush`). Future **Surprise me!** ideas and overnight features adapt to those tastes automatically.
- **Keeps exports private.** Single-file offline HTML exports strip metadata, inline sprites, inject an ephemeral storage shim and strict Content Security Policy (CSP), and block child names, robot names, private hosts, and custom blocklist entries across all visible labs.

### Practical Everyday Flows

1. **Create a lab in 30 seconds:** Open **Arcade GameLab** from Pi Home and click **New GameLab**. Enter a child name, age, language (`en`, `de`, `es`, or `ja`), robot name, and theme (`auto`, `cyber`, `celestial`, `classic`, `forest`, or `ocean`). Leave the speech fields blank to start in typing-first mode.
2. **Build from an idea or hit Surprise me!:** Open the Child Screen (`~child`) on a tablet, Chromebook, or desktop (installable as a Progressive Web App). The child types an idea or taps **Surprise me!** to let the robot pitch and build a fresh game based on observed tastes.
3. **Arm one overnight feature:** Open the **Your Games** drawer and tap **Night Extra** on any game. During the configured overnight window, the robot adds one focused feature, snapshots the previous HTML in SQLite, verifies the new build, and disarms the toggle automatically so it never loops.
4. **Try, Keep, or Revert the next morning:** When the child opens the lab, the upgrade banner lets them **Try first**, **Keep it**, or **Change back** with one tap. Reverting restores the exact pre-upgrade snapshot unless the child already made newer edits.
5. **Share a game offline with friends:** In Parent View (`~games`), open a game menu and choose **Export offline HTML**. The server verifies privacy rules, bundles the embedded Pixel Forge runtime and assets into one standalone `.html` file, and adds a clean **Download Game** button for friends.

### Prerequisites

- Node.js `>=26.15.1`
- Pi Roam `>=1.12.0`
- Chrome or Chromium (required only for `npm run test:page`)
- Optional: LLVM `clang` and `wasm-ld` (required only to recompile `pixel-forge/gamelab_pixel_forge.c`)

### Installation

```bash
git clone https://github.com/mars-llm/pi-roam-arcade-gamelab.git
cd pi-roam-arcade-gamelab
npm install --ignore-scripts
npm run check
npm test
pi-roam plugin install . --yes
```

### Configuration

Copy `.env.example` to `.env` if you want local test or privacy-scanner overrides. All runtime settings—lab profiles, daily quotas, overnight schedule, privacy blocklists, speech service URLs, tokens, and optional external asset sidecars—are stored inside Pi Roam SQLite (`ArcadeStore`) and Pi Roam `Secrets`.

### Built-In Features vs. Optional Add-Ons

| Capability | Built-In (Zero Sidecars) | Optional Add-On |
| --- | --- | --- |
| **Kid and Parent Views** | Three-zone KidView (6 themes), ParentView, in-app Arcade Studio (`~studio`), 4-language UI (`en`, `de`, `es`, `ja`) | None |
| **Typing and Voice** | Typing-first mode (`speechUrl = ""`) | Connect [`pi-speech`](https://github.com/badlogic/pi-roam-voice) or `sts-server` in **Speech service** for hands-free voice, 16 kHz Butterworth barge-in DSP, first-clause TTS, and pre-cached reaction audio |
| **Pixel Art and Sprites** | Embedded C/WASM Pixel Forge (`118.7 KiB` WASM + QAT-INT4 weights) with SQLite cache and zero-fetch browser runtime | Set `sidecars.assetApiUrl` and `sidecars.assetBaseUrl` in Studio for an external asset catalog (including `*-sheet-4x4.png` animated actor sheets) |
| **Pre-Flight Validator** | V8 syntax parser, O(N) TDZ analyzer, unclosed-`<script>` guard, sprite-slicing and double-flip checks, creation-time anti-softlock/fairness gate, 60 FPS and privacy auditor | None |
| **Offline Export** | Single-file HTML export with inlined assets, Pixel Forge runtime, ephemeral storage shim, strict CSP, and Download button | None |
| **Schedulers** | Disabled by default (`overnightEnabled = false`, `dailyResetEnabled = false`) | Enable in **Pipeline & Safety** with an IANA timezone |

### Roles and Permissions

| Role | `Studio` | `Robot` (Lab) | `Speech` |
| --- | --- | --- | --- |
| **Viewer** | Read accessible labs, quotas, upgrades, preferences, HTML audit, and export preview | Read profile and games, play games locally (`gameUrl`), join read-only voice stream | Read speech URL and token status |
| **Participant** | Trigger `Surprise Me`, toggle `Auto-Improve`, keep/revert upgrades, record ideas/preferences/audits, report lab errors (scoped to labs with `participate` on `Robot`), forge sprites, and propose upgrades (requires `build` on `Robot`) | Play and interact in the lab (`participate`: `show`, `reportErrors`, voice audio); save, edit, and undo games (`build` for robot agents and editors) | Read speech URL and token status |
| **Editor** | Grant `+1` bonus slot, run overnight upgrades, apply model routing, reset lab context, and clear lab alerts (scoped to labs with `configure` on `Robot`) | Rename, hide, and delete games; configure lab settings; use ParentView and offline export | Read speech URL and token status |
| **Admin** | All Editor permissions, plus update Studio settings, delete ideas, and read multi-lab Studio streams | All Editor permissions, plus member and role management | Configure speech URL, token, and voice previews |

### Credits and Inspiration

- **Mario Zechner ([@badlogic](https://github.com/badlogic))**: Arcade GameLab is an independent MIT plugin inspired by Mario Zechner's original GameLab concept for Pi Roam ([`badlogic/pi-gamelab`](https://github.com/badlogic/pi-gamelab))—the playful robot-face and voice-loop studio for building sandboxed HTML5 games with kids. Arcade GameLab expands that inspiration with typing-first zero-sidecar operation, embedded C/WASM Pixel Forge sprites, pre-flight V8/TDZ validation, multi-lab Arcade Studio quotas, one-shot Overnight Auto-Improve with snapshot revert, taste-driven Surprise Me!, 6 visual themes, 4 languages (`en`, `de`, `es`, `ja`), and privacy-vetted offline HTML export.
- **Earendil Inc.**: Creators of [Pi Roam](https://github.com/earendil-works/pi-roam), whose plugin, Chord storage, workspace permission, and session architecture power every view and server handler here.
- **License and Project Policies**:
  - Owned code, documentation, graphics, screenshots, and Pixel Forge assets: [LICENSE](LICENSE) (MIT, Copyright (c) 2026 Marsmensch).
  - Third-party components and attributions: [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
  - Security policy and disclosure process: [SECURITY.md](SECURITY.md).
  - Contribution guidelines: [CONTRIBUTING.md](CONTRIBUTING.md).
  - Release history: [CHANGELOG.md](CHANGELOG.md).

---

## For Coding Agents

### Repository Purpose

Standalone Pi Roam plugin (`arcade.gamelab`) providing multi-lab HTML5 game creation, pre-flight V8/TDZ validation, embedded WASM Pixel Forge, optional real-time voice with 16 kHz barge-in DSP, one-shot overnight upgrades with snapshot revert, and privacy-vetted offline HTML export.

### Directory Tree

```text
pi-roam-arcade-gamelab/
├── assets/               # logo.svg, libs/ (gamelab-kit.min.js), svg-arcade/, templates/, screenshots/
├── pixel-forge/          # C99 SIMD128 kernel, QAT-INT4 weights, MODEL_CARD.md
├── scripts/              # build-wasm.sh, build-pixel-forge.mjs, check-privacy-hygiene.mjs, generate-svg-arcade.py, train-brains.mjs
├── server/               # Server handlers: things-lab, thing-studio, http-routes, http-utils, automation, external-assets
├── store/                # Chord SQLite schema (14 tables), mappers, robots-games, studio mutations
├── test/                 # Unit, server, worker, audit, i18n, validator, voice, and Pixel Forge tests
│   └── page/             # 3 real-Chromium Pi Roam 1.12 openPage browser tests
├── voice/                # Client VoiceEngine, 16 kHz Butterworth barge-in DSP, PCM playback, instant reaction cache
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
  Server <--> SQLite["ArcadeStore (SQLite, 14 Tables)\nGames · Quotas · Preferences · Upgrades · Snapshots · Voice Profiles · Forged Cache"]
  Server -. "Optional" .-> Sidecars["Optional Sidecars\nsts-server (Voice) · External Asset Catalog"]
```

- **Entry points**: `plugin.ts` (manifest contract), `server.ts` (server facet), `store.ts` (SQLite store), `web.tsx` (React UI facet), `worker.ts` (agent tools).
- **Data flow**: UI and worker tools call Chord things (`RobotKind`, `StudioKind`, `SpeechKind`). Server handlers enforce per-lab authorization and V8/TDZ validation before writing to SQLite (`ArcadeStore`). `GameFrame` renders games from `/x/arcade.gamelab/game/:workspace/:robot/:game` inside an opaque-origin sandboxed iframe with an HTTP `Content-Security-Policy` response header (while offline HTML exports inject a strict `<meta>` CSP into `<head>`).
- **External interfaces**: Optional `sts-server` WebSocket bridge (`/x/arcade.gamelab/voice/...`), optional asset catalog HTTP API (`sidecars.assetApiUrl`), public Pixel Forge routes (`/x/arcade.gamelab/forge/*`), and signed dynamic PWA manifest (`/x/arcade.gamelab/manifest/:workspace/:robot`).

### Setup, Lint, and Test Commands

```bash
npm install --ignore-scripts
npm run format           # Format code with Biome
npm run check            # TypeScript + Biome (zero warnings) + pi-roam plugin check
npm run check:privacy    # Scan tracked files for private hosts, IPs, paths, secrets, and auto-learned store names
npm run check:licenses   # Audit production dependency licenses
npm test                 # Run unit, server, worker, audit, voice, and Pixel Forge tests
npm run test:page        # Run 3 real-Chromium Pi Roam 1.12 openPage browser tests
./scripts/build-wasm.sh  # Rebuild pixel-forge/*.wasm and regenerate pixel-forge-data.ts
```

### Environment Variables

| Variable | Required | Purpose |
| --- | --- | --- |
| `ARCADE_PRIVACY_BLOCKLIST_FILE` | No | Optional path to a local newline-delimited private blocklist file for `npm run check:privacy` |
| `ARCADE_PRIVACY_STORE_DB` | No | Optional path to a local Pi Roam `store.sqlite` for autonomous lab/privacy-name discovery |
| `ARCADE_PRIVACY_EXTRA` | No | Comma-separated extra private terms (min 3 chars) blocked by `npm run check:privacy` |
| `CHROMIUM_BIN` | No | Override Chrome or Chromium binary path for `npm run test:page` |
| `PI_ROAM_BROWSER_TESTS` | No | Set to `1` to run real-Chromium `openPage` tests (set automatically by `npm run test:page`) |

### Conventions

- Write all documentation, templates, code, and comments in English using ASD-STE100 style (short sentences, active voice, zero marketing clichés).
- Keep functions small, typed, and free of Biome warnings.
- Keep runtime UI localization bundles (`messages.ts`, `voice/instant-phrases.ts`, `voice/speech-text.ts`) in 100% parity across `en`, `de`, `es`, and `ja`.
- Separate synthetic test fixtures and screenshots from real user data. Never commit personal names, live UUIDs, or private hosts.

### Boundaries and Restricted Zones

- Do not hand-edit `pixel-forge-data.ts`. Regenerate it with `npm run build:forge`.
- Do not change the 14-table SQLite schema in `store/schema.ts` without an explicit migration plan.
- Do not weaken CSP headers, socket-level IPv4/IPv6 SSRF checks (`server/http-utils.ts`), cross-lab authorization (`server/thing-studio.ts`), V8/TDZ validation, or privacy export filters.
- Never commit `.env`, secrets, build artifacts, or external asset packs.
- Never run destructive Git commands without explicit user approval.
- Edit `LICENSE` or `THIRD_PARTY_NOTICES.md` only with verified upstream source proof.
