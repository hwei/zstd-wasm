/**
 * Hand-written TypeScript wrapper over the standalone zstd decode WASM.
 *
 * The WASM is built with `emcc -sSTANDALONE_WASM=1 --no-entry`, so there is no
 * emscripten JS glue and no dynamic code generation (`eval` / `new Function`),
 * which keeps it usable in WeChat / Douyin mini-games.
 *
 * The caller owns instantiation: pass a loader that uses `WXWebAssembly`,
 * `TTWebAssembly` or the standard `WebAssembly` API. Nothing here touches
 * mini-game globals.
 */

/** Result of a decode call: `ok` carries bytes, otherwise a zstd error code. */
export type ZstdResult<T> = { ok: true; data: T } | { ok: false; code: number };

/** Declared content size of the first frame in a buffer. */
export type ZstdSizeResult =
    | { ok: true; size: number }
    /** `code` is a zstd error code, or a {@link ZstdApiErrorCode}. */
    | { ok: false; code: number };

/** Wrapper-level error codes, distinct from native zstd codes (negative). */
export const ZstdApiErrorCode = {
    ContentSizeError: 1,
    ContentSizeUnknown: 2,
    ContentSizeTooLarge: 3,
    ExceedsMaxSize: 4,
    InvalidArgument: 5,
    Disposed: 6,
    TrailingData: 7,
} as const;

/** Mirrors ZSTD_CONTENTSIZE_UNKNOWN / ZSTD_CONTENTSIZE_ERROR (i64 in WASM → bigint). */
export const ZSTD_CONTENTSIZE_UNKNOWN = 0xffffffffffffffffn;
export const ZSTD_CONTENTSIZE_ERROR = 0xfffffffffffffffen;

const NATIVE_ZSTD_ERROR_NAMES: Record<number, string> = {
    0: 'No error detected',
    1: 'Error (generic)',
    10: 'Unknown frame descriptor',
    12: 'Version not supported',
    14: 'Unsupported frame parameter',
    16: 'Frame requires too much memory for decoding',
    20: 'Corrupted block detected',
    22: "Restored data doesn't match checksum",
    30: 'Dictionary is corrupted',
    32: 'Dictionary mismatch',
    34: 'Cannot create Dictionary from provided samples',
    40: 'Unsupported parameter',
    42: 'Parameter is out of bound',
    44: 'tableLog requires too much memory : unsupported',
    46: 'Unsupported max Symbol Value : too large',
    48: 'Specified maxSymbolValue is too small',
    60: 'Operation not authorized at current processing stage',
    62: 'Context should be init first',
    64: 'Allocation error : not enough memory',
    66: 'workSpace buffer is not large enough',
    70: 'Destination buffer is too small',
    72: 'Src size is incorrect',
    74: 'Operation on NULL destination buffer',
    100: 'Frame index is too large',
    102: 'Seekable IO error',
    104: 'Destination buffer is wrong',
    105: 'Source buffer is wrong',
};

const API_ERROR_NAMES: Record<number, string> = {
    [ZstdApiErrorCode.ContentSizeError]: 'Invalid zstd frame or content size error',
    [ZstdApiErrorCode.ContentSizeUnknown]: 'Zstd frame content size is unknown',
    [ZstdApiErrorCode.ContentSizeTooLarge]: 'Zstd content size exceeds uint32 range',
    [ZstdApiErrorCode.ExceedsMaxSize]: 'Decompressed size exceeds maxSize limit',
    [ZstdApiErrorCode.InvalidArgument]: 'Invalid argument',
    [ZstdApiErrorCode.Disposed]: 'Zstd decoder already disposed',
    [ZstdApiErrorCode.TrailingData]: 'Input has bytes after the first zstd frame',
};

function nativeZstdErrorEnum(code: number): number | null {
    if (code < 0 && code >= -120) return -code;
    if (code > 4294901760) return 4294967296 - code >>> 0;
    return null;
}

/** Human-readable name for a zstd or wrapper error code. */
export function zstdErrorName(code: number): string {
    if (Object.prototype.hasOwnProperty.call(API_ERROR_NAMES, code)) {
        return API_ERROR_NAMES[code];
    }
    const nativeCode = nativeZstdErrorEnum(code);
    if (nativeCode !== null && NATIVE_ZSTD_ERROR_NAMES[nativeCode]) {
        return NATIVE_ZSTD_ERROR_NAMES[nativeCode];
    }
    return `Unknown error (${code})`;
}

/** Raw WASM exports. `memory` may be replaced on growth; always re-read `.buffer`. */
interface ZstdWasmExports {
    memory: WebAssembly.Memory;
    _initialize?: () => void;
    zstd_version(): number;
    zstd_is_error(code: number): number;
    zstd_get_frame_content_size(srcPtr: number, srcSize: number): bigint;
    zstd_find_frame_compressed_size(srcPtr: number, srcSize: number): number;
    zstd_decompress(dstPtr: number, dstCap: number, srcPtr: number, srcSize: number): number;
    zstd_dstream_create(): number;
    zstd_dstream_free(ds: number): number;
    zstd_dstream_init(ds: number): number;
    zstd_dstream_set_window_log_max(ds: number, windowLogMax: number): number;
    zstd_dstream_decompress(
        ds: number, dstPtr: number, dstCap: number, dstPosPtr: number,
        srcPtr: number, srcSize: number, srcPosPtr: number,
    ): number;
    zstd_dstream_in_size(): number;
    zstd_dstream_out_size(): number;
    wasm_malloc(size: number): number;
    wasm_free(ptr: number): void;
}

const textDecoder = new TextDecoder();

/** One-shot decoder. Bytes returned by {@link decompress} are independent copies. */
export interface ZstdDecompressor {
    /** Declared content size of the first frame in `src`. */
    getDecompressedSize(src: Uint8Array): ZstdSizeResult;
    /** Compressed size of the first frame in `src`; compare with `src.length` to detect trailing frames. */
    getFrameCompressedSize(src: Uint8Array): ZstdSizeResult;
    /**
     * Decode a single frame. `data` is an independent copy of the WASM heap view.
     * Input holding more than one frame is rejected with
     * {@link ZstdApiErrorCode.TrailingData}; use a stream decoder for that.
     */
    decompress(src: Uint8Array, options?: { maxSize?: number }): ZstdResult<Uint8Array>;
    dispose(): void;
}

/** Bounded-step streaming decoder. */
export interface ZstdStreamDecoder {
    /** Append compressed input (copied into the WASM heap). */
    push(input: Uint8Array): void;
    /**
     * Produce at most `maxOutput` bytes. `data` is a view into the WASM heap and
     * is only valid until the next call; `slice()` it to keep it.
     * `frameEnd` is true once a frame is fully decoded and its checksum verified.
     * `needInput` is true once every pushed byte has been consumed; if it is true
     * while `frameEnd` is false and no more input arrives, the stream was truncated.
     */
    step(maxOutput: number):
        | { ok: true; data: Uint8Array; frameEnd: boolean; needInput: boolean }
        | { ok: false; code: number };
    /** Reuse the context for the next input. */
    reset(): void;
    dispose(): void;
}

/** A loaded WASM instance plus factory methods. */
export interface ZstdWasmInstance {
    /** zstd library version baked into the WASM, e.g. "1.5.7". */
    readonly version: string;
    createDecompressor(): ZstdDecompressor;
    createStreamDecoder(options?: { windowLogMax?: number }): ZstdStreamDecoder;
    /** Drop every decoder and release the instance; the linear memory is reclaimed. */
    dispose(): void;
}

/**
 * Instantiation strategy, so mini-games can use `WXWebAssembly` / `TTWebAssembly`
 * (which only accept in-package paths) while web uses the standard API.
 */
export type ZstdWasmInstantiate =
    | ((imports: WebAssembly.Imports) => Promise<WebAssembly.WebAssemblyInstantiatedSource>);

function readCString(exports: ZstdWasmExports, ptr: number): string {
    const heap = new Uint8Array(exports.memory.buffer);
    let end = ptr;
    while (heap[end] !== 0) end++;
    return textDecoder.decode(heap.subarray(ptr, end));
}

function isError(exports: ZstdWasmExports, code: number): boolean {
    return exports.zstd_is_error(code) !== 0;
}

class ZstdDecompressorImpl implements ZstdDecompressor {
    private inputPtr = 0;
    private inputSize = 0;
    private outputPtr = 0;
    private outputSize = 0;
    private disposed = false;

    constructor(private readonly exports: ZstdWasmExports) {}

    private ensureInput(src: Uint8Array): number {
        if (src.length === 0) return 0;
        if (this.inputSize < src.length) {
            if (this.inputPtr) this.exports.wasm_free(this.inputPtr);
            this.inputPtr = this.exports.wasm_malloc(src.length);
            this.inputSize = src.length;
        }
        if (!this.inputPtr) return 0;
        new Uint8Array(this.exports.memory.buffer).set(src, this.inputPtr);
        return this.inputPtr;
    }

    private ensureOutput(size: number): number {
        if (size === 0) return this.outputPtr;
        if (this.outputSize < size) {
            if (this.outputPtr) this.exports.wasm_free(this.outputPtr);
            this.outputPtr = this.exports.wasm_malloc(size);
            this.outputSize = size;
        }
        return this.outputPtr;
    }

    getDecompressedSize(src: Uint8Array): ZstdSizeResult {
        if (this.disposed) return { ok: false, code: ZstdApiErrorCode.Disposed };
        const inputPtr = this.ensureInput(src);
        if (!inputPtr && src.length > 0) return { ok: false, code: ZstdApiErrorCode.InvalidArgument };
        const size = this.exports.zstd_get_frame_content_size(inputPtr, src.length);
        if (size === ZSTD_CONTENTSIZE_ERROR) return { ok: false, code: ZstdApiErrorCode.ContentSizeError };
        if (size === ZSTD_CONTENTSIZE_UNKNOWN) return { ok: false, code: ZstdApiErrorCode.ContentSizeUnknown };
        if (size > 0xffffffffn) return { ok: false, code: ZstdApiErrorCode.ContentSizeTooLarge };
        return { ok: true, size: Number(size) };
    }

    getFrameCompressedSize(src: Uint8Array): ZstdSizeResult {
        if (this.disposed) return { ok: false, code: ZstdApiErrorCode.Disposed };
        const inputPtr = this.ensureInput(src);
        if (!inputPtr && src.length > 0) return { ok: false, code: ZstdApiErrorCode.InvalidArgument };
        const code = this.exports.zstd_find_frame_compressed_size(inputPtr, src.length);
        if (isError(this.exports, code)) return { ok: false, code };
        return { ok: true, size: code };
    }

    decompress(src: Uint8Array, options?: { maxSize?: number }): ZstdResult<Uint8Array> {
        if (this.disposed) return { ok: false, code: ZstdApiErrorCode.Disposed };
        const frameResult = this.getFrameCompressedSize(src);
        if (!frameResult.ok) return frameResult;
        if (frameResult.size !== src.length) return { ok: false, code: ZstdApiErrorCode.TrailingData };
        const sizeResult = this.getDecompressedSize(src);
        if (!sizeResult.ok) return sizeResult;
        const maxSize = options?.maxSize ?? 0xffffffff;
        if (sizeResult.size > maxSize) return { ok: false, code: ZstdApiErrorCode.ExceedsMaxSize };
        const inputPtr = this.ensureInput(src);
        const outputPtr = this.ensureOutput(sizeResult.size);
        const code = this.exports.zstd_decompress(outputPtr, sizeResult.size, inputPtr, src.length);
        if (isError(this.exports, code)) return { ok: false, code };
        const heap = new Uint8Array(this.exports.memory.buffer);
        return { ok: true, data: heap.slice(outputPtr, outputPtr + code) };
    }

    dispose(): void {
        if (this.disposed) return;
        this.disposed = true;
        if (this.inputPtr) this.exports.wasm_free(this.inputPtr);
        if (this.outputPtr) this.exports.wasm_free(this.outputPtr);
        this.inputPtr = this.outputPtr = 0;
        this.inputSize = this.outputSize = 0;
    }
}

class ZstdStreamDecoderImpl implements ZstdStreamDecoder {
    private readonly ds: number;
    private posPtr: number;
    private inputPtr = 0;
    private inputSize = 0;
    private inputFilled = 0;
    private inputConsumed = 0;
    private outputPtr = 0;
    private outputSize = 0;
    private disposed = false;

    constructor(private readonly exports: ZstdWasmExports, windowLogMax?: number) {
        this.ds = exports.zstd_dstream_create();
        if (!this.ds) throw new Error('zstd: failed to create decompression stream');
        this.posPtr = exports.wasm_malloc(8);
        if (!this.posPtr) {
            exports.zstd_dstream_free(this.ds);
            throw new Error('zstd: failed to allocate position scratch');
        }
        if (windowLogMax !== undefined) {
            const code = exports.zstd_dstream_set_window_log_max(this.ds, windowLogMax);
            if (isError(exports, code)) {
                this.dispose();
                throw new Error(`zstd: windowLogMax rejected: ${code} ${zstdErrorName(code)}`);
            }
        }
        this.reset();
    }

    push(input: Uint8Array): void {
        if (this.disposed) throw new Error(zstdErrorName(ZstdApiErrorCode.Disposed));
        if (input.length === 0) return;
        const live = this.inputFilled - this.inputConsumed;
        if (live === 0) {
            this.inputConsumed = 0;
            this.inputFilled = 0;
        }
        if (this.inputSize < this.inputFilled + input.length) {
            // Compact the unconsumed tail before growing so a long stream does not
            // keep reallocating on every push.
            const nextSize = Math.max(this.inputSize * 2, this.inputFilled + input.length);
            const nextPtr = this.exports.wasm_malloc(nextSize);
            if (!nextPtr) throw new Error('zstd: failed to grow input buffer');
            if (live > 0) {
                new Uint8Array(this.exports.memory.buffer).copyWithin(
                    nextPtr, this.inputPtr + this.inputConsumed, this.inputPtr + this.inputFilled,
                );
            }
            if (this.inputPtr) this.exports.wasm_free(this.inputPtr);
            this.inputPtr = nextPtr;
            this.inputSize = nextSize;
            this.inputConsumed = 0;
            this.inputFilled = live;
        }
        new Uint8Array(this.exports.memory.buffer).set(input, this.inputPtr + this.inputFilled);
        this.inputFilled += input.length;
    }

    step(maxOutput: number):
        | { ok: true; data: Uint8Array; frameEnd: boolean; needInput: boolean }
        | { ok: false; code: number } {
        if (this.disposed) return { ok: false, code: ZstdApiErrorCode.Disposed };
        if (!(maxOutput > 0)) return { ok: false, code: ZstdApiErrorCode.InvalidArgument };
        const outputPtr = this.ensureOutput(maxOutput);
        if (!outputPtr) return { ok: false, code: ZstdApiErrorCode.InvalidArgument };
        new DataView(this.exports.memory.buffer).setUint32(this.posPtr, 0, true);
        new DataView(this.exports.memory.buffer).setUint32(this.posPtr + 4, this.inputConsumed, true);
        const code = this.exports.zstd_dstream_decompress(
            this.ds, outputPtr, maxOutput, this.posPtr,
            this.inputPtr, this.inputFilled, this.posPtr + 4,
        );
        if (isError(this.exports, code)) return { ok: false, code };
        // The call may have grown (and therefore replaced) the memory buffer:
        // re-read both views instead of reusing pre-call ones.
        const view = new DataView(this.exports.memory.buffer);
        const produced = view.getUint32(this.posPtr, true);
        this.inputConsumed = view.getUint32(this.posPtr + 4, true);
        const data = new Uint8Array(this.exports.memory.buffer).subarray(outputPtr, outputPtr + produced);
        return {
            ok: true,
            data,
            frameEnd: code === 0,
            needInput: this.inputConsumed >= this.inputFilled,
        };
    }

    reset(): void {
        if (this.disposed) return;
        const code = this.exports.zstd_dstream_init(this.ds);
        if (isError(this.exports, code)) {
            throw new Error(`zstd: stream reset failed: ${code} ${zstdErrorName(code)}`);
        }
        this.inputConsumed = 0;
        this.inputFilled = 0;
    }

    private ensureOutput(size: number): number {
        if (this.outputSize < size) {
            if (this.outputPtr) this.exports.wasm_free(this.outputPtr);
            this.outputPtr = this.exports.wasm_malloc(size);
            this.outputSize = size;
        }
        return this.outputPtr;
    }

    dispose(): void {
        if (this.disposed) return;
        this.disposed = true;
        this.exports.zstd_dstream_free(this.ds);
        if (this.posPtr) this.exports.wasm_free(this.posPtr);
        if (this.inputPtr) this.exports.wasm_free(this.inputPtr);
        if (this.outputPtr) this.exports.wasm_free(this.outputPtr);
        this.inputPtr = this.outputPtr = this.posPtr = 0;
        this.inputSize = this.outputSize = 0;
    }
}

/**
 * Instantiate the zstd decode WASM.
 *
 * @param instantiate receives the import object and must resolve an instantiated
 *   source. Web: `imports => WebAssembly.instantiateStreaming(fetch(url), imports)`.
 *   Mini-game: `imports => WXWebAssembly.instantiate('/wasmcode/zstd-<hash>.wasm.br', imports)`.
 */
export async function instantiateZstdWasm(instantiate: ZstdWasmInstantiate): Promise<ZstdWasmInstance> {
    const imports: WebAssembly.Imports = {
        env: { emscripten_notify_memory_growth: () => {} },
    };
    const source = await instantiate(imports);
    const exports = source.instance.exports as unknown as ZstdWasmExports;
    exports._initialize?.();

    const decoders = new Set<{ dispose(): void }>();
    let disposed = false;
    const assertLive = () => {
        if (disposed) throw new Error(zstdErrorName(ZstdApiErrorCode.Disposed));
    };

    return {
        version: readCString(exports, exports.zstd_version()),
        createDecompressor(): ZstdDecompressor {
            assertLive();
            const decoder = new ZstdDecompressorImpl(exports);
            decoders.add(decoder);
            return decoder;
        },
        createStreamDecoder(options?: { windowLogMax?: number }): ZstdStreamDecoder {
            assertLive();
            const decoder = new ZstdStreamDecoderImpl(exports, options?.windowLogMax);
            decoders.add(decoder);
            return decoder;
        },
        dispose(): void {
            if (disposed) return;
            disposed = true;
            for (const decoder of decoders) decoder.dispose();
            decoders.clear();
        },
    };
}
