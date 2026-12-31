#!/usr/bin/env bash
# SPDX-License-Identifier: MIT
# Copyright (c) 2026 Marsmensch <928334+Marsmensch@users.noreply.github.com>
# Reproducible C99 -> WASM SIMD128 build for pixel-forge/gamelab_pixel_forge.c
# Uses imported linear memory and table to match pixel-forge.ts runtime instantiation.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
SRC="${ROOT_DIR}/pixel-forge/gamelab_pixel_forge.c"
OUT="${ROOT_DIR}/pixel-forge/gamelab_pixel_forge.wasm"

clang --target=wasm32 -O3 -msimd128 -nostdlib \
  -Wl,--no-entry \
  -Wl,--export-dynamic \
  -Wl,--import-memory=env,__linear_memory \
  -Wl,--import-table \
  -Wl,--initial-memory=262144 \
  -Wl,--max-memory=262144 \
  -Wl,--global-base=163840 \
  -Wl,-z,stack-size=32768 \
  -o "${OUT}" "${SRC}"

echo "Built ${OUT} ($(wc -c < "${OUT}" | tr -d ' ') bytes)"
node "${ROOT_DIR}/scripts/build-pixel-forge.mjs"
