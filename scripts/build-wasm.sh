#!/usr/bin/env bash
# Build the decode-only zstd WASM with emscripten (standalone, no JS glue).
#
# Requires emcc on PATH (emsdk). For a machine without emsdk, use
# scripts/build-wasm-docker.sh, which runs this script inside emscripten/emsdk.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ZSTD_VERSION="${ZSTD_VERSION:-v1.5.7}"
BUILD_DIR="${BUILD_DIR:-$ROOT/build}"
OUT="${OUT:-$ROOT/packages/zstd-wasm/public/zstd.wasm}"

if ! command -v emcc >/dev/null 2>&1; then
    echo "error: emcc not found. Install emsdk or use scripts/build-wasm-docker.sh" >&2
    exit 1
fi

mkdir -p "$BUILD_DIR"
if [ ! -d "$BUILD_DIR/zstd" ]; then
    git clone --depth 1 --branch "$ZSTD_VERSION" https://github.com/facebook/zstd.git "$BUILD_DIR/zstd"
fi

ZSTD_LIB="$BUILD_DIR/zstd/lib"
# Decoding only: no compress/, no dictBuilder/, no multithreaded sources.
SOURCES=(
    "$ZSTD_LIB/common/debug.c"
    "$ZSTD_LIB/common/entropy_common.c"
    "$ZSTD_LIB/common/error_private.c"
    "$ZSTD_LIB/common/fse_decompress.c"
    "$ZSTD_LIB/common/pool.c"
    "$ZSTD_LIB/common/threading.c"
    "$ZSTD_LIB/common/xxhash.c"
    "$ZSTD_LIB/common/zstd_common.c"
    "$ZSTD_LIB/decompress/huf_decompress.c"
    "$ZSTD_LIB/decompress/zstd_ddict.c"
    "$ZSTD_LIB/decompress/zstd_decompress.c"
    "$ZSTD_LIB/decompress/zstd_decompress_block.c"
)

mkdir -p "$(dirname "$OUT")"
emcc -O3 -flto -fno-exceptions -fno-rtti \
    -sSTANDALONE_WASM=1 --no-entry -sERROR_ON_UNDEFINED_SYMBOLS=1 \
    -sINITIAL_MEMORY=1048576 -sALLOW_MEMORY_GROWTH=1 \
    -I "$ZSTD_LIB" "$ROOT/src/zstd_decode.c" "${SOURCES[@]}" \
    -o "$OUT"

echo "built $OUT ($(wc -c <"$OUT") bytes, zstd $ZSTD_VERSION)"
