import { defineConfig, type Options } from 'tsup';

const shared: Options = {
  format: ['esm', 'cjs'],
  target: 'node18.18',
  platform: 'node',
  splitting: false,
  shims: true,
  esbuildOptions(options, { format }) {
    // Keep the independently emitted writer out of both public reader bundles.
    const entry = './fulltextBuilderRuntime' + (format === 'cjs' ? '.cjs' : '.js');
    options.define = { ...options.define, __SSO_FULLTEXT_BUILDER_ENTRY__: JSON.stringify(entry) };
    options.external = [...options.external ?? [], entry];
    if (format !== 'cjs') return;
    // The URL of tsup's own shim is wrong for paths with characters such as # or %.
    options.define['import.meta.url'] = 'moduleUrl';
    options.banner = { js: '"use strict";const moduleUrl=require("node:url").pathToFileURL(__filename).href;' };
  },
};

// One build owns declarations and cleanup. The parallel reader build
// writes just the two excluded files and leaves all other outputs alone.
export default defineConfig([
  {
    ...shared,
    entry: {
      index: 'src/index.ts',
      stringSearchBuilderWorker: 'src/stringSearchBuilderWorker.ts',
      fulltextBuilderRuntime: 'src/fulltext/runtime/build-index.mjs',
    },
    dts: { entry: ['src/index.ts', 'src/fulltext.ts'] },
    clean: ['!fulltext.js', '!fulltext.cjs'],
  },
  {
    ...shared,
    entry: { fulltext: 'src/fulltext.ts' },
    minifyWhitespace: true,
  },
]);
