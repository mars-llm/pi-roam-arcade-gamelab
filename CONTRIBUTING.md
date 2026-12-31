# Contributing to Arcade GameLab

Arcade GameLab follows upstream Pi Roam plugin conventions.

## Prerequisites

- Node.js `>=26.15.1`
- Chrome or Chromium (for `npm run test:page`; override the binary path with `CHROMIUM_BIN`)
- Optional: LLVM `clang` and `wasm-ld` (only required to modify `pixel-forge/gamelab_pixel_forge.c`; Apple `clang` on macOS does not target `wasm32`)

## Development Workflow

```bash
npm install --ignore-scripts
npm run format
npm run check
npm run check:privacy
npm test
npm run test:page
```

## Guidelines

- **Zero mandatory sidecars**: All builds, tests, and game creation flows must pass on a stock Pi Roam server with no voice server and no external asset server.
- **No personal or private infrastructure data**: Never commit real names, private hostnames, Tailscale domains, IP addresses, local paths, or secrets. CI runs `npm run check:privacy` and `gitleaks`.
- **Strict English docs and comments**: Write all docs, templates, code, and comments in English using ASD-STE100 style.
- **Complete 4-language runtime UI**: Add user-facing UI strings to `messages.ts` with 100% key parity across `en`, `de`, `es`, and `ja` (verified by `test/i18n.test.ts`).
- **Elanor design tokens**: Use Pi Roam `--semantic-*` design tokens in ParentView and StudioView.
- **Focused modules**: Keep new modules cohesive and testable.
