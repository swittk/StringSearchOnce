import { defineConfig } from 'tsup';

export default defineConfig({
  entry: {
    index: 'src/index.ts',
    stringSearchBuilderWorker: 'src/stringSearchBuilderWorker.ts',
    fulltext: 'src/fulltext.ts',
    fulltextBuilderRuntime: 'src/fulltext/runtime/build-index.mjs',
  },
  format: ['esm', 'cjs'],
  target: 'node18.18',
  platform: 'node',
  dts: { entry: ['src/index.ts', 'src/fulltext.ts'] },
  splitting: false,
  clean: true,
  shims: true,
  esbuildOptions(options, { format }) {
    // Keep the independently emitted writer out of both public reader bundles.
    const entry = './fulltextBuilderRuntime' + (format === 'cjs' ? '.cjs' : '.js');
    options.define = { ...options.define, __SSO_FULLTEXT_BUILDER_ENTRY__: JSON.stringify(entry) };
    options.external = [...options.external ?? [], entry];
  },
});
