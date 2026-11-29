import { createReadStream, openSync, closeSync, writeSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { analyzerProfile, compileAnalyzer } from './analyzer.mjs';
const [directory, kind = 'intl-word'] = process.argv.slice(2), output = join(directory, 'analyzed', kind);
mkdirSync(output, { recursive: true });
const started = performance.now(), cpuStarted = process.cpuUsage(), memoryBefore = process.memoryUsage(), lengths = [];
const analyzer = analyzerProfile(kind), analyze = compileAnalyzer(analyzer), digest = createHash('sha256'), sourceDigest = createHash('sha256');
const fd = openSync(join(output, 'tokens.jsonl'), 'w'); let documents = 0, tokens = 0, tokenBytes = 0;
try {
  for await (const line of createInterface({ input: createReadStream(join(directory, 'docs.jsonl')), crlfDelay: Infinity })) {
    sourceDigest.update(line + '\n'); const row = JSON.parse(line), titleTokens = analyze(row.title), bodyTokens = analyze(row.body);
    const serialized = JSON.stringify({ id: row.id, titleTokens, bodyTokens }) + '\n';
    const bytes = Buffer.from(serialized); let written = 0; while (written < bytes.length) written += writeSync(fd, bytes, written, bytes.length - written);
    digest.update(bytes); tokenBytes += bytes.length; tokens += titleTokens.length + bodyTokens.length; lengths.push(titleTokens.length + bodyTokens.length); documents++;
    if (documents % 100000 === 0) console.log(JSON.stringify({ documents, tokens }));
  }
} finally { closeSync(fd); }
const queries = JSON.parse(readFileSync(join(directory, 'queries.json')));
const queryBytes = Buffer.from(JSON.stringify(queries.map(query => ({ ...query, tokens: analyze(query.text) }))) + '\n');
writeFileSync(join(output, 'queries.tokens.json'), queryBytes);
lengths.sort((a, b) => a - b);
const manifest = { analyzer, sourceDocumentSha256: sourceDigest.digest('hex'), tokenFileSha256: digest.digest('hex'), documents, tokens, tokenBytes, queryCount: queries.length, queryTokenFileSha256: createHash('sha256').update(queryBytes).digest('hex'),
  tokenLengths: { min: lengths[0] ?? 0, p50: lengths[Math.ceil(documents * .5) - 1] ?? 0, p95: lengths[Math.ceil(documents * .95) - 1] ?? 0,
    p99: lengths[Math.ceil(documents * .99) - 1] ?? 0, max: lengths[documents - 1] ?? 0, mean: tokens / (documents || 1) },
  export: { wallMs: performance.now() - started, cpu: process.cpuUsage(cpuStarted), memoryBefore, memoryAfter: process.memoryUsage(), peakRssKiB: process.resourceUsage().maxRSS } };
writeFileSync(join(output, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
console.log(JSON.stringify(manifest));
