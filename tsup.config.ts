import { defineConfig } from 'tsup';

export default defineConfig({
  entry: ['src/index.ts', 'src/stringSearchBuilderWorker.ts', 'src/fulltext.ts'],
  format: ['esm', 'cjs'],
  target: 'node18.18',
  platform: 'node',
  dts: { entry: ['src/index.ts', 'src/fulltext.ts'] },
  splitting: false,
  clean: true,
  shims: true,
});
