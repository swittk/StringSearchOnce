import { PacketDirectory } from './packet-directory-build.mjs';
import { DIRECTORY_ROWS, directoryBytes } from './packet-directory.mjs';
import {lengthNormalization} from './ranking.mjs';
import {unlink} from 'node:fs/promises';
import {join} from 'node:path';
import {createReadStream} from 'node:fs';
import {createHash} from 'node:crypto';
import {ReorderingFiles} from './reordering-build-io.mjs';
import { BAND_COUNT, BAND_SYMBOLS } from './packet-bands.mjs';
import {PacketEncoder} from './packet-encode.mjs';
import {writePacketTerms} from './packet-terms.mjs';
import {SCORE_FORMAT, SCORE_ORDER, EMPTY_SCORE_SHA256} from './score-dictionary.mjs';

const nextTurn = () => new Promise(resolve => setImmediate(resolve));
const staged = ['short.h', 'long.k', 'short.k', 'model', 'table', 'long.p'];

/** Without `termRows` the input is in its final order. Its blocks then pass
 * through one at a time, however long the list is. With `models`, returns the one
 * which the packets use, perhaps a new one, and does not write it. */
export async function writePackets({reader, termRows, permutation, mirror, length, files, workspaceDirectory,
  check, budget, plan, models}) {
  const {source, inputs, proof, expected} = reader;
  const directory = join(workspaceDirectory, 'packet-parts');
  // Each head row has at most 3 x 76 bits plus a per-block terminal
  // and descriptor. Positions take at most 12 bits per posting field.
  const maximumHeads = 32 * expected.postingRows + 48 * source.blocks + 409600;
  const maximumPositions = 3 * expected.postingRows + 4 * source.blocks;
  const maximumMetadata = 3 * source.termBytes + 64 * source.vocabulary + 1024;
  const offsetBytes = !models && Math.max(maximumHeads, maximumPositions, maximumMetadata) > 0xffffffff ? 8 : 4;
  const packet = {version: 4, offsetBytes, 'long.h': 0, 'short.p': 0};
  // Encoder backings 6 bytes/symbol plus 4 per state. Reserve tables,
  // scratch columns, raw and compressed shard and streaming I/O buffers.
  const trainBands = Boolean(models) || offsetBytes === 4 && source.blocks >= DIRECTORY_ROWS;
  const bandBytes = trainBands ? BAND_COUNT * BAND_SYMBOLS * 14 : 0;
  const reservation = bandBytes + 64 * 12 + 2 ** 21 + 12 * (plan.maximum + 16 * 31) + plan.fenceBytes +
    12 * (plan.pages + 1);
  budget.claim('packet-workspace', reservation);
  let packedDirectory, stage, reserved = false, spooling = false;
  try {
    budget.claim('packet-spool', 0);
    spooling = true;
    stage = new ReorderingFiles(directory, staged, {
      claim(name, size) { budget.claim('packet-' + name, size); },
      release(name) { budget.release('packet-' + name); },
    });
    function spool(name, bytes) {
      budget.grow('packet-spool', bytes.length);
      stage.write(name, bytes);
    }
    const encoder = new PacketEncoder({
      ...source, check, offsetBytes, trainBands, models,
      reserve(size) {
        budget.claim('packet-symbols', size);
        reserved = true;
      },
      length,
      write(name, bytes) {
        if (name === 'long.h') files.write('postings.heads', bytes);
        else if (name === 'short.p') files.write('postings.positions', bytes);
        else if (name === 'long.k' && packedDirectory) packedDirectory.append(bytes);
        else spool(name, bytes);
      },
    });
    // The score witnesses of each long list, found while its frequencies are counted.
    const witnesses = [];
    let long = 0;
    function rank(block) {
      const {docs, counts} = block;
      for (let j = 0; j < docs.length; j++) {
        const n = length(docs[j]), f = 3 * counts[2 * j] + counts[2 * j + 1];
        encoder.top.put(f / lengthNormalization(n, encoder.average), f, n);
      }
    }
    for (let pass = 0; pass < 2; pass++) {
      reader.reset();
      await reader.visitTerms(async (ordinal, df, first, blocks, originalMaximum) => {
        check();
        if (termRows) {
          await termRows.load(reader, df, first, blocks, mirror);
          await termRows.sort(permutation.oldToNew);
        }
        encoder.termBlock = 0;
        if (df > 256 && !termRows) {
          encoder.top.reset();
          if (pass) { encoder.top.term = witnesses[long++]; encoder.top.words[0] = witnesses[long++]; }
        }
        if (pass && df > 256 && termRows) {
          encoder.top.reset();
          for (let j = 0; j < df; j++) {
            const row = termRows.order[j], length = mirror.lengths[termRows.docs[row]];
            const f = 3 * termRows.counts[2 * row] + termRows.counts[2 * row + 1];
            const value = f / lengthNormalization(length, encoder.average);
            encoder.top.put(value, f, length);
            if ((j & 8191) === 8191) { await nextTurn(); check(); }
          }
        }
        let maximum = 0;
        for (let i = 0; i < blocks; i++) {
          const start = i * 256;
          const block = termRows ? termRows.block(start, Math.min(256, df - start), permutation.oldToNew)
            : reader.block(reader.descriptor(first + i), false);
          if (!pass && !termRows && df > 256) rank(block);
          let value = encoder.block(df, block);
          if (value instanceof Promise) value = await value;
          if (pass) maximum = Math.max(maximum, value);
          if ((i & 31) === 31) { await nextTurn(); check(); }
        }
        if (!pass && !termRows && df > 256) witnesses.push(encoder.top.term, encoder.top.words[0]);
        if (pass && !Object.is(maximum, originalMaximum)) throw Error('Mapped term maximum differs');
        if ((ordinal & 255) === 255) { await nextTurn(); check(); }
      });
      reader.complete();
      if (!pass) {
        const wide = encoder.counts[0];
        encoder.freeze(wide >= DIRECTORY_ROWS);
        if (models || offsetBytes === 4 && wide >= DIRECTORY_ROWS) {
          budget.claim('packet-directory', directoryBytes(wide) + 52 * DIRECTORY_ROWS + 48 + 16384);
          packedDirectory = new PacketDirectory(wide, bytes => spool('long.k', bytes));
          packet.version = 8;
          encoder.inheritFrequencies = true;
          packet.longRows = wide;
        }
        packet.modelMap = models ? true : encoder.modelMap;
        packet.modelBytes = models ? 0 : encoder.modelBytes;
        if (models) packet.shared = true;
        if (encoder.tableSlots) packet.tableSlots = encoder.tableSlots;
      }
    }
    await encoder.finish();
    const [wide, small, rows, points] = encoder.counts;
    if (wide + small !== source.blocks || rows !== expected.postingRows || points !== expected.positions)
      throw Error('Packet projection coverage differs');
    const pins = stage.pins();
    stage.finish();
    stage = undefined;
    for (const name of staged) {
      const target = name === 'long.p' ? 'postings.positions' : 'postings.heads';
      packet[name] = files.size(target);
      const hash = createHash('sha256');
      for await (const chunk of createReadStream(join(directory, name))) {
        check();
        hash.update(chunk);
        files.write(target, chunk);
      }
      if (hash.digest('hex') !== pins[name].sha256 ||
          files.size(target) !== packet[name] + pins[name].bytes) throw Error('Staged packet differs');
    }
    for (const name of staged) await unlink(join(directory, name));
    budget.release('packet-spool');
    spooling = false;
    packet.rank = packet.model;
    packet.shards = await writePacketTerms({inheritFrequencies: packet.version === 8, inputs, source, proof, check, plan, offsetBytes,
      write: (name, bytes) => files.write(name, bytes)});
    const scoreManifest = {format: SCORE_FORMAT, mode:'literal', order:SCORE_ORDER, entries:0,
      rows:source.blocks, headerBytes:0, entryBytes:8, valuesSha256:EMPTY_SCORE_SHA256};
    const metadata = ['blocks.bin', 'lexicon.bin', 'terms.bin'].map(name => ({
      name, firstSlot:0, pageCount:0, decodedBytes:0, storedBytes:0, virtual:true,
    }));
    return {packet, model: encoder.model, scoreManifest, metadata};
  } finally {
    try { stage?.close(); } finally {
      if (packedDirectory) budget.release('packet-directory');
      if (spooling) budget.release('packet-spool');
      if (reserved) budget.release('packet-symbols');
      budget.release('packet-workspace');
    }
  }
}
