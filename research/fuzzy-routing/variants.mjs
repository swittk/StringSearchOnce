import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build, version as compilerVersion } from 'esbuild';

const here = dirname(fileURLToPath(import.meta.url));
export const repository = resolve(here, '../..');
export const modes = ['baseline', 'cold-gram-first', 'always-gram-first'];

/** Compile a one-site routing substitution without modifying production source. */
export async function variants() {
  const root = repository, directory = await mkdtemp(resolve(tmpdir(), 'fuzzy-routing-'));
  const source = await readFile(resolve(root, 'src/fuzzy.ts'), 'utf8');
  const site = 'let plan = gramPlan(q);';
  assert.equal(source.split(site).length, 2, 'routing source seam must occur exactly once');
  const config = { bundle: true, format: 'esm', platform: 'node', target: 'node18.18',
    logLevel: 'silent', sourcemap: false };
  const hashes = {};
  for (const name of (await readdir(resolve(root, 'src'))).filter(name => name.endsWith('.ts')).sort().map(name => 'src/' + name)) {
    hashes[name] = createHash('sha256').update(await readFile(resolve(root, name))).digest('hex');
  }
  for (const name of (await readdir(here)).filter(name => /\.(ts|mjs)$/.test(name)).sort()) {
    hashes['research/fuzzy-routing/' + name] =
      createHash('sha256').update(await readFile(resolve(here, name))).digest('hex');
  }
  for (const name of ['dist/index.js', 'dist/fuzzy.js', 'package.json', 'package-lock.json', 'tsup.config.ts'])
    hashes[name] = createHash('sha256').update(await readFile(resolve(root, name))).digest('hex');
  const provenance = { productionControl: 'Built package entries dist/index.js and dist/fuzzy.js', compiler: { name: 'esbuild', version: compilerVersion }, commit: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim(),
    trackedChanges: execFileSync('git', ['status', '--porcelain', '--untracked-files=no'],
      { cwd: root, encoding: 'utf8' }).trim(), hashes };
  try {
    const apis = {};
    for (const mode of modes) {
      if (mode === 'baseline') {
        apis[mode] = await import(pathToFileURL(resolve(root, 'dist/fuzzy.js'))); continue;
      }
      const contents = 'import { researchGramPlan } from ' + JSON.stringify(resolve(here, 'plan.ts')) + ';\n' +
        source.replace(site, 'let plan = researchGramPlan(q, ' + JSON.stringify(mode) +
          ', this.loaded !== undefined) ?? gramPlan(q);');
      const outfile = resolve(directory, mode + '.mjs');
      await build({ ...config, stdin: { contents, resolveDir: resolve(root, 'src'),
        loader: 'ts', sourcefile: 'fuzzy-routing-' + mode + '.ts' }, outfile });
      apis[mode] = await import(pathToFileURL(outfile));
    }
    await build({ ...config, stdin: {
      contents: 'export { researchGramPlan, snapshotAggregatePlan } from ' + JSON.stringify(resolve(here, 'plan.ts')) + ';\n' +
        'export { prepareFuzzy } from ' + JSON.stringify(resolve(root, 'src/fuzzyMatch.ts')) + ';',
      resolveDir: root, loader: 'ts', sourcefile: 'routing-plan.ts'
    }, outfile: resolve(directory, 'plan.mjs') });
    return { core: await import(pathToFileURL(resolve(root, 'dist/index.js'))), apis,
      planner: await import(pathToFileURL(resolve(directory, 'plan.mjs'))), provenance,
      async dispose() { await rm(directory, { recursive: true, force: true }); } };
  } catch (error) {
    await rm(directory, { recursive: true, force: true }); throw error;
  }
}
