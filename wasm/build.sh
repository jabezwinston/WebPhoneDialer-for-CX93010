#!/usr/bin/env bash
# Copyright (c) 2026 Jabez Winston
# Date : 10-Mar-2026
# Developed with assistance from Anthropic Claude Code
# SPDX-License-Identifier: MIT

# Build the echo canceller to WebAssembly with plain clang + wasm-ld
# (no Emscripten). The output, wasm/aec.wasm, is committed so the app runs
# without a toolchain; rebuild only after editing aec.c.
#
# Requires: clang and lld with the wasm32 target
#   (Ubuntu/Debian: apt install clang lld)
set -euo pipefail
cd "$(dirname "$0")"

CLANG=${CLANG:-clang}

"$CLANG" --target=wasm32 -O3 -flto \
  -msimd128 -mbulk-memory \
  -nostdlib -ffreestanding -fno-builtin \
  -Wall -Wextra \
  -Wl,--no-entry -Wl,--strip-all -Wl,--lto-O3 \
  -Wl,-z,stack-size=16384 \
  -o aec.wasm aec.c

echo "built $(pwd)/aec.wasm ($(wc -c < aec.wasm) bytes)"
