# zstd-wasm

Decode-only [Zstandard](https://facebook.github.io/zstd/) WebAssembly with a hand-written TypeScript wrapper.

- **Decode only** — compression and dictionary building are not compiled in.
- **No emscripten JS glue** — the WASM is a standalone module and the wrapper talks to its exports directly, so there is no `eval` / `new Function` and it loads in WeChat (`WXWebAssembly`) and Douyin (`TTWebAssembly`) mini-games.
- **Streaming** — a bounded-step decoder built on `ZSTD_decompressStream`, so a large frame can be decoded while yielding to the main thread between steps.

| | raw | brotli q11 |
| --- | --- | --- |
| `zstd.wasm` (zstd 1.5.7, decode only) | ~72 KB | ~22 KB |

## Layout

```
src/zstd_decode.c            C API exported to WASM (one-shot + streaming decode)
scripts/build-wasm.sh        emscripten build (needs emcc on PATH)
scripts/build-wasm-docker.sh same build inside emscripten/emsdk (needs only Docker)
packages/zstd-wasm/          npm package: src/index.ts wrapper, test, vite build
.github/workflows/ci.yml     build + type check + tests + size report
.github/workflows/publish.yml tag-triggered publish via npm trusted publishing (OIDC)
```

## Build

With emsdk on the machine:

```bash
scripts/build-wasm.sh
```

Without it (Docker only — no toolchain installation on the host):

```bash
scripts/build-wasm-docker.sh
```

Both write `packages/zstd-wasm/public/zstd.wasm`. Pin the zstd version with `ZSTD_VERSION=v1.5.7`.

Package:

```bash
cd packages/zstd-wasm
npm ci
npx tsc --noEmit -p tsconfig.lib.json
npm run build      # dist/index.mjs, dist/index.d.ts, dist/zstd.wasm
npm test           # smoke tests against the real WASM
```

## Usage

The caller owns instantiation, so mini-games can pass `WXWebAssembly` / `TTWebAssembly` while web uses the standard API.

```ts
import { instantiateZstdWasm } from '@h00w/zstd-wasm';

// Web
const zstd = await instantiateZstdWasm(imports => WebAssembly.instantiateStreaming(fetch(zstdUrl), imports));

// WeChat mini-game: the file must live in a subpackage and be brotli-compressed
const zstd = await instantiateZstdWasm(imports => WXWebAssembly.instantiate('/wasmcode/zstd-<hash>.wasm.br', imports));

// One-shot
const decoder = zstd.createDecompressor();
const result = decoder.decompress(compressedBytes);
if (result.ok) use(result.data);   // independent copy of the WASM heap view
else throw new Error(`zstd failed: ${result.code}`);

// Streaming: at most `maxOutput` bytes per step
const stream = zstd.createStreamDecoder({ windowLogMax: 23 });
stream.push(compressedBytes);
for (;;) {
    const step = stream.step(512 * 1024);
    if (!step.ok) throw new Error(`zstd failed: ${step.code}`);
    if (step.data.length) consume(step.data);   // heap view: valid until the next call
    if (step.needInput && step.data.length === 0) {
        if (!step.frameEnd) throw new Error('truncated zstd stream');
        break;
    }
}

zstd.dispose();   // releases decoders and the linear memory
```

### Contracts worth knowing

- One-shot `decompress` rejects input that holds more than one frame (`ZstdApiErrorCode.TrailingData`); use a stream decoder for concatenated frames.
- A stream keeps decoding across concatenated frames; `frameEnd` is true once a frame is fully decoded and its checksum verified.
- Truncation is not reported as an error code: when `needInput` is true and `frameEnd` is false, the input ended mid-frame. Callers must check this.
- `step().data` is a view into the WASM heap; `slice()` it to keep it past the next call.
- WASM linear memory only grows. Call `dispose()` when the decoder is no longer needed (for example after startup assets are ready) so the memory is reclaimed.

## 发布

Publishing uses [npm trusted publishing (OIDC)](https://docs.npmjs.com/trusted-publishers) — no npm token and no 2FA prompt during the workflow.

One-time setup, which needs a signed-in browser session on npmjs.com:

1. The package must already exist on the registry, so the first version is published by hand (this is the only step that needs your security key):
   ```bash
   cd packages/zstd-wasm
   npm publish --access public
   ```
2. On npmjs.com: package → Settings → Trusted Publisher → GitHub Actions, with
   - Organization or user: `hwei`
   - Repository: `zstd-wasm`
   - Workflow filename: `publish.yml`
   - Allowed actions: allow `npm publish`
3. A new trusted-publisher configuration must complete its first publish within 2 days, so create it right before the first tagged release.

After that, pushing a `v*` tag publishes automatically:

```bash
npm version 0.2.0        # in packages/zstd-wasm
git push origin v0.2.0
```

## License

MIT. Zstandard is BSD/GPLv2 dual-licensed; see the upstream project for its terms.
