/*
 * zstd decode-only C API for a standalone WebAssembly build.
 *
 * Built with `emcc -sSTANDALONE_WASM=1 --no-entry`, so there is no emscripten JS
 * glue: the TypeScript wrapper talks to these exports directly. Only decoding is
 * exposed; compression and dictionary building are not compiled in.
 */
#include <stddef.h>
#include <stdint.h>

#define ZSTD_STATIC_LINKING_ONLY
#include "zstd.h"

#define EXPORT(name) __attribute__((export_name(#name), visibility("default")))

/** zstd library version string, e.g. "1.5.7". */
EXPORT(zstd_version)
const char* zstd_version(void) { return ZSTD_versionString(); }

/** Non-zero when `code` is a zstd error code rather than a size/result. */
EXPORT(zstd_is_error)
unsigned zstd_is_error(size_t code) { return ZSTD_isError(code); }

/**
 * Declared content size of the first frame in `src`.
 * Returns ZSTD_CONTENTSIZE_UNKNOWN (0ULL - 1) or ZSTD_CONTENTSIZE_ERROR (0ULL - 2)
 * when the frame header does not carry a usable size.
 */
EXPORT(zstd_get_frame_content_size)
unsigned long long zstd_get_frame_content_size(const void* src, size_t srcSize) {
    return ZSTD_getFrameContentSize(src, srcSize);
}

/** One-shot decode of a single frame. Returns the decoded size or an error code. */
EXPORT(zstd_decompress)
size_t zstd_decompress(void* dst, size_t dstCap, const void* src, size_t srcSize) {
    return ZSTD_decompress(dst, dstCap, src, srcSize);
}

/**
 * Compressed size of the first frame in `src`, so callers can detect trailing
 * frames before a one-shot decode. Returns an error code on malformed input.
 */
EXPORT(zstd_find_frame_compressed_size)
size_t zstd_find_frame_compressed_size(const void* src, size_t srcSize) {
    return ZSTD_findFrameCompressedSize(src, srcSize);
}

/* ---- streaming decode (ZSTD_decompressStream) ---------------------------- */

/** ZSTD_DStream* as a linear-memory address; 0 on allocation failure. */
EXPORT(zstd_dstream_create)
void* zstd_dstream_create(void) { return ZSTD_createDStream(); }

EXPORT(zstd_dstream_free)
size_t zstd_dstream_free(void* ds) { return ZSTD_freeDStream(ds); }

/** Reset the context so it can decode the next input. */
EXPORT(zstd_dstream_init)
size_t zstd_dstream_init(void* ds) { return ZSTD_initDStream(ds); }

/** Reject inputs whose window exceeds `windowLogMax`, bounding heap growth. */
EXPORT(zstd_dstream_set_window_log_max)
size_t zstd_dstream_set_window_log_max(void* ds, int windowLogMax) {
    return ZSTD_DCtx_setParameter(ds, ZSTD_d_windowLogMax, windowLogMax);
}

/**
 * Advance one bounded step.
 *   consumes src[*srcPos .. srcSize) and writes dst[*dstPos .. dstCap),
 *   updating both positions in place.
 * Returns ZSTD_decompressStream's result: 0 = the current frame is fully decoded
 * and verified (including its content checksum), >0 = hint for the next input
 * size, or an error code (see zstd_is_error).
 * A single stream keeps decoding across concatenated frames.
 */
EXPORT(zstd_dstream_decompress)
size_t zstd_dstream_decompress(void* ds, void* dst, size_t dstCap, size_t* dstPos,
                               const void* src, size_t srcSize, size_t* srcPos) {
    ZSTD_outBuffer out = { dst, dstCap, *dstPos };
    ZSTD_inBuffer in = { src, srcSize, *srcPos };
    const size_t result = ZSTD_decompressStream(ds, &out, &in);
    *dstPos = out.pos;
    *srcPos = in.pos;
    return result;
}

EXPORT(zstd_dstream_in_size)
size_t zstd_dstream_in_size(void) { return ZSTD_DStreamInSize(); }

EXPORT(zstd_dstream_out_size)
size_t zstd_dstream_out_size(void) { return ZSTD_DStreamOutSize(); }

/* ---- linear memory allocation for the wrapper --------------------------- */

EXPORT(wasm_malloc)
void* wasm_malloc(size_t size) { return __builtin_malloc(size); }

EXPORT(wasm_free)
void wasm_free(void* ptr) { __builtin_free(ptr); }
