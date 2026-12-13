import { defineConfig } from 'tsdown'

export default defineConfig({
  entry: {
    index: 'lib/types/index.js',
    hybrid: 'lib/types/hybrid.js',
    config: 'lib/types/config.js',
  },
  outDir: 'lib',
  format: ['esm'],
  platform: 'node',
  target: 'es2024',
  fixedExtension: false,
  dts: false,
  clean: false,
  // Hybrid must extend the public BasicCompactionEngine instance.
  deps: { neverBundle: ['@deepseek-ai/dsh-compaction-basic'] },
  outputOptions: { chunkFileNames: 'shared-[hash].js' },
})
