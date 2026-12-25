#!/usr/bin/env bash
# Run scripts/build-wasm.sh inside the official emscripten image.
# Needs only Docker; no emsdk installation on the host.
#
#   scripts/build-wasm-docker.sh            # emsdk 4.0.16 (same as CI)
#   EMSDK_IMAGE=emscripten/emsdk:4.0.16 scripts/build-wasm-docker.sh
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
IMAGE="${EMSDK_IMAGE:-emscripten/emsdk:4.0.16}"

# MSYS/Git Bash on Windows needs the path untouched by MSYS conversion.
MSYS_NO_PATHCONV=1 docker run --rm \
    -v "$ROOT:/work" -w /work \
    -e ZSTD_VERSION="${ZSTD_VERSION:-v1.5.7}" \
    "$IMAGE" bash scripts/build-wasm.sh
