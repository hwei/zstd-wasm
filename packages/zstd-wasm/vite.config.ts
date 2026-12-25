import { defineConfig } from 'vite'
import dts from 'vite-plugin-dts'
import { resolve } from 'path'

export default defineConfig({
  plugins: [
    dts({
      tsconfigPath: './tsconfig.lib.json',
      rollupTypes: true
    })
  ],
  // Let assets be referenced with relative paths.
  base: './',
  build: {
    lib: {
      entry: resolve(__dirname, 'src/index.ts'),
      formats: ['es'],
    },
    sourcemap: true,
    // Minimal transformation: TS to JS only.
    minify: false,
    target: 'esnext',
    rollupOptions: {
      output: {
        entryFileNames: '[name].mjs',
        chunkFileNames: '[name]-[hash].mjs',
        format: 'es',
        compact: false,
        indent: '  ',
      },
      external: [],
      preserveEntrySignatures: 'strict',
    }
  },

  server: {
    port: 3151,
  },
  // The built WASM is copied from here into dist/ by vite's publicDir handling.
  publicDir: 'public',
})
