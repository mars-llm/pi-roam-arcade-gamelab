# Pixel Forge Model Card

Copyright (c) 2026 Marsmensch `<928334+Marsmensch@users.noreply.github.com>`. Licensed under the MIT License (see [LICENSE](../LICENSE)).

## Overview

Pixel Forge is a zero-dependency, deterministic Micro-WASM SIMD128 + QAT-INT4 pixel-art generator embedded inside `arcade.gamelab`:

- **`gamelab_pixel_forge.c` / `.wasm`** (~11 KB): Standalone C99 WebAssembly SIMD128 kernel with zero libc, zero heap allocation, fixed 256 KB linear memory, and sub-millisecond inference per strip.
- **`autotile_q4.bin`** (~50 KB): Quantized 4-bit weights for tileable 9-tile (`3x3`) 16x16 terrain strips across 6 materials (`brick`, `stone`, `moss`, `wood`, `metal`, `basalt`), with deterministic 24x24 scaling.
- **`animator_q4.bin`** (~57 KB): Quantized 4-bit skip-connection animator generating 4-frame `walk`, `jump`, and `attack` cycles from an 8-role idle anchor.

## Training Provenance and Licensing

- Procedural 8-role pixel-art geometry generated all training samples. No copyrighted or non-commercial third-party artwork entered training.
- External training scripts are not required at runtime and are not bundled in this plugin repository.
- Rebuild `gamelab_pixel_forge.wasm` and `pixel-forge-data.ts` from `pixel-forge/gamelab_pixel_forge.c` using `./scripts/build-wasm.sh` (requires LLVM `clang` and `wasm-ld`).
