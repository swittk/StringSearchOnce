import { openSync, readSync, fstatSync, mkdirSync, lstatSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { writeAll } from '../../src/fulltext/runtime/paged-storage.mjs';
import { closeOwned, finishCleanup, cleanupAll } from '../../src/fulltext/runtime/owned-resources.mjs';
import { BASE_GROUP_FILES as hybridFiles } from '../../src/fulltext/runtime/repack-document-groups.mjs';

// Bounded file fixtures for generated indexes; no corpus inputs or command entry point.
const BUFFER_BYTES = 65536;
const assert = (ok, message) => { if (!ok) throw new Error(message); };

export class FileSink {
  constructor(directory, names = hybridFiles, smallNames = ['manifest.json', 'source-manifest.json', 'repack-proof.json']) {
    this.directory = directory; this.files = new Map(); this.created = [];
    mkdirSync(directory, { recursive: true });
    for (const name of [...names, ...smallNames]) {
      try { lstatSync(join(directory, name)); }
      catch (error) { if (error.code === 'ENOENT') continue; throw error; }
      throw new Error('Output already contains hybrid index file: ' + name);
    }
    try {
      for (const name of names) {
        const path = join(directory, name), fd = openSync(path, 'wx');
        this.created.push(path);
        const file = { fd, bytes: undefined, at: 0 }; this.files.set(name, file);
        file.bytes = Buffer.allocUnsafeSlow(BUFFER_BYTES);
      }
    } catch (error) {
      finishCleanup([() => this.close(), () => this.removeCreated()], true); throw error;
    }
  }
  flush(file) {
    if (file.at) { writeAll(file.fd, file.bytes.subarray(0, file.at)); file.at = 0; }
  }
  write(name, bytes) {
    const file = this.files.get(name);
    let at = 0;
    while (at < bytes.length) {
      if (!file.at && bytes.length - at >= BUFFER_BYTES) { writeAll(file.fd, bytes.subarray(at)); return; }
      const count = Math.min(bytes.length - at, BUFFER_BYTES - file.at);
      bytes.copy(file.bytes, file.at, at, at + count); file.at += count; at += count;
      if (file.at === BUFFER_BYTES) this.flush(file);
    }
  }
  finishStreams() {
    for (const file of this.files.values()) this.flush(file);
    this.close();
  }
  close() {
    cleanupAll([...this.files.values()].map(file => () => closeOwned(file, 'fd')));
    for (const file of this.files.values()) file.bytes = undefined;
  }
  removeCreated() {
    cleanupAll(this.created.map(path => () => {
      try { unlinkSync(path); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    }));
  }
  writeSmall(name, bytes) {
    assert(bytes.length <= 65536, 'Hybrid small artifact exceeds 64 KiB');
    const path = join(this.directory, name), owned = { fd: openSync(path, 'wx') };
    this.created.push(path);
    let failed = false;
    try { writeAll(owned.fd, bytes); }
    catch (error) { failed = true; throw error; }
    finally { finishCleanup([() => closeOwned(owned, 'fd')], failed); }
    return path;
  }
}

export function verifyPersisted(directory, expected, check) {
  const scratch = Buffer.allocUnsafeSlow(BUFFER_BYTES), observed = {};
  for (const [name, pin] of Object.entries(expected)) {
    const owned = { fd: openSync(join(directory, name), 'r') };
    let failed = false;
    try {
      assert(fstatSync(owned.fd).size === pin.bytes, 'Persisted hybrid file size differs');
      const hash = createHash('sha256');
      let at = 0;
      while (at < pin.bytes) {
        check();
        const length = Math.min(BUFFER_BYTES, pin.bytes - at), count = readSync(owned.fd, scratch, 0, length, at);
        assert(count === length, 'Incomplete persisted hybrid read');
        hash.update(scratch.subarray(0, count)); at += count;
      }
      const sha256 = hash.digest('hex');
      assert(sha256 === pin.sha256, 'Persisted hybrid file hash differs');
      observed[name] = { bytes: at, sha256 };
    } catch (error) { failed = true; throw error; }
    finally { finishCleanup([() => closeOwned(owned, 'fd')], failed); }
  }
  return observed;
}
