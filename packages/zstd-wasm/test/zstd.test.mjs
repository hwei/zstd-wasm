// Smoke tests against the real WASM. Run with `npm test` after `npm run build`
// (the test imports dist/index.mjs and reads dist/zstd.wasm).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { zstdCompressSync, constants } from 'node:zlib'
import { instantiateZstdWasm, zstdErrorName, ZstdApiErrorCode } from '../dist/index.mjs'

const wasm = await readFile(new URL('../dist/zstd.wasm', import.meta.url))

const compress = (input, { level = 19 } = {}) =>
    zstdCompressSync(Buffer.from(input), {
        params: {
            [constants.ZSTD_c_compressionLevel]: level,
            [constants.ZSTD_c_checksumFlag]: 1,
        },
    })

const newInstance = () =>
    instantiateZstdWasm(imports => WebAssembly.instantiate(wasm, imports))

const sample = () => Buffer.from('hello zstd '.repeat(20000))

test('exports and version', async () => {
    const zstd = await newInstance()
    assert.match(zstd.version, /^\d+\.\d+\.\d+/)
    zstd.dispose()
})

test('one-shot decode matches the original', async () => {
    const zstd = await newInstance()
    const decoder = zstd.createDecompressor()
    const original = sample()
    const result = decoder.decompress(new Uint8Array(compress(original)))
    assert.ok(result.ok, result.ok ? '' : zstdErrorName(result.code))
    assert.deepEqual(Buffer.from(result.data), original)
    decoder.dispose()
    zstd.dispose()
})

test('one-shot decode rejects multi-frame input', async () => {
    const zstd = await newInstance()
    const decoder = zstd.createDecompressor()
    const first = sample()
    const two = Buffer.concat([compress(first), compress('second frame')])
    assert.equal(decoder.getFrameCompressedSize(new Uint8Array(two)).ok, true)
    const result = decoder.decompress(new Uint8Array(two))
    assert.equal(result.ok, false)
    assert.equal(result.code, ZstdApiErrorCode.TrailingData)
    decoder.dispose()
    zstd.dispose()
})

test('maxSize is enforced and reported', async () => {
    const zstd = await newInstance()
    const decoder = zstd.createDecompressor()
    const result = decoder.decompress(new Uint8Array(compress(sample())), { maxSize: 16 })
    assert.equal(result.ok, false)
    assert.equal(result.code, ZstdApiErrorCode.ExceedsMaxSize)
    decoder.dispose()
    zstd.dispose()
})

test('truncated input fails', async () => {
    const zstd = await newInstance()
    const decoder = zstd.createDecompressor()
    const compressed = compress(sample())
    const result = decoder.decompress(new Uint8Array(compressed.subarray(0, compressed.length - 8)))
    assert.equal(result.ok, false)
    decoder.dispose()
    zstd.dispose()
})

test('stream decoder walks concatenated frames with bounded steps', async () => {
    const zstd = await newInstance()
    const stream = zstd.createStreamDecoder()
    const first = sample()
    const second = Buffer.from('second frame')
    stream.push(new Uint8Array(Buffer.concat([compress(first), compress(second)])))

    const chunks = []
    let frameEnds = 0
    let steps = 0
    for (;;) {
        const result = stream.step(64 * 1024)
        assert.ok(result.ok, result.ok ? '' : zstdErrorName(result.code))
        assert.ok(result.data.length <= 64 * 1024)
        if (result.data.length) chunks.push(Buffer.from(result.data))
        steps++
        if (result.frameEnd) frameEnds++
        if (result.needInput && result.data.length === 0) break
        assert.ok(steps < 10000, 'stream did not terminate')
    }
    assert.equal(frameEnds, 2)
    assert.deepEqual(Buffer.concat(chunks), Buffer.concat([first, second]))
    stream.dispose()
    zstd.dispose()
})

test('stream decoder accepts segmented pushes', async () => {
    const zstd = await newInstance()
    const stream = zstd.createStreamDecoder()
    const original = sample()
    const compressed = compress(original)
    for (let offset = 0; offset < compressed.length; offset += 1024) {
        stream.push(new Uint8Array(compressed.subarray(offset, offset + 1024)))
    }
    const chunks = []
    for (;;) {
        const result = stream.step(128 * 1024)
        assert.ok(result.ok, result.ok ? '' : zstdErrorName(result.code))
        if (result.data.length) chunks.push(Buffer.from(result.data))
        if (result.needInput && result.data.length === 0) break
    }
    assert.deepEqual(Buffer.concat(chunks), original)
    stream.dispose()
    zstd.dispose()
})

test('stream decoder reuses its context after reset', async () => {
    const zstd = await newInstance()
    const stream = zstd.createStreamDecoder()
    const drain = input => {
        stream.reset()
        stream.push(new Uint8Array(input))
        const chunks = []
        for (;;) {
            const result = stream.step(64 * 1024)
            assert.ok(result.ok, result.ok ? '' : zstdErrorName(result.code))
            if (result.data.length) chunks.push(Buffer.from(result.data))
            if (result.needInput && result.data.length === 0) break
        }
        return Buffer.concat(chunks)
    }
    const a = sample()
    const b = Buffer.from('another payload '.repeat(500))
    assert.deepEqual(drain(compress(a)), a)
    assert.deepEqual(drain(compress(b)), b)
    stream.dispose()
    zstd.dispose()
})

test('stream decoder reports truncation via needInput', async () => {
    const zstd = await newInstance()
    const stream = zstd.createStreamDecoder()
    const compressed = compress(sample())
    stream.push(new Uint8Array(compressed.subarray(0, compressed.length - 8)))
    let drained = false
    for (let i = 0; i < 64; i++) {
        const result = stream.step(64 * 1024)
        assert.ok(result.ok, result.ok ? '' : zstdErrorName(result.code))
        if (result.needInput) {
            // No more input and the frame never ended: the caller must treat this
            // as a truncated stream rather than a successful decode.
            assert.equal(result.frameEnd, false)
            drained = true
            break
        }
    }
    assert.ok(drained, 'truncated input must drain without frameEnd')
    stream.dispose()
    zstd.dispose()
})

test('windowLogMax rejects oversized windows', async () => {
    const zstd = await newInstance()
    const big = Buffer.alloc(4 * 1024 * 1024)
    for (let i = 0; i < big.length; i++) big[i] = (i * 2654435761) >>> 24
    const stream = zstd.createStreamDecoder({ windowLogMax: 10 })
    stream.push(new Uint8Array(compress(big)))
    const result = stream.step(256 * 1024)
    assert.equal(result.ok, false)
    assert.match(zstdErrorName(result.code), /too much memory/)
    stream.dispose()
    zstd.dispose()
})

test('dispose invalidates decoders and the instance', async () => {
    const zstd = await newInstance()
    const decoder = zstd.createDecompressor()
    zstd.dispose()
    const result = decoder.decompress(new Uint8Array(compress('x')))
    assert.equal(result.ok, false)
    assert.equal(result.code, ZstdApiErrorCode.Disposed)
    assert.throws(() => zstd.createDecompressor(), /disposed/i)
})

test('input is not detached or mutated', async () => {
    const zstd = await newInstance()
    const decoder = zstd.createDecompressor()
    const compressed = new Uint8Array(compress('ownership'))
    const copy = compressed.slice()
    assert.ok(decoder.decompress(compressed).ok)
    assert.deepEqual(compressed, copy)
    decoder.dispose()
    zstd.dispose()
})
