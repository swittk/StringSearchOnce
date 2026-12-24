import { Worker, workerData, parentPort } from 'node:worker_threads';
import { compactRuntime } from './slice-build.mjs';

const SHARED_BYTES = 131072;

/** Run a compaction step in a thread of its own. The caller's event loop stays
 * free for searches, and the memory of the step is returned when the thread ends.
 * The caller's storage serves its reads and writes. */
export function compactInThread(root, store, { signal, ...options }, sink) {
  return new Promise((resolve, reject) => {
    // Import from a script, so that an inherited --input-type stays valid.
    const worker = new Worker(`import(${JSON.stringify(import.meta.url)}).then(runtime => runtime.serveCompaction())`,
      { eval: true, workerData: { root, options } });
    const abort = () => worker.postMessage({ abort: true });
    let result, failure;
    const fail = error => { failure ??= { error: signal?.aborted ? signal.reason : error }; };
    worker.on('message', async message => {
      if (message.result) { result = message.result; return; }
      if (message.error) { fail(message.error); return; }
      const { id, generation, stream, offset, length, bytes, into } = message;
      try {
        if (bytes) { await sink.write(generation, stream, offset, bytes); worker.postMessage({ id }); return; }
        // The storage may keep its bytes, so copy them to memory which the thread uses again.
        const read = await store.read(generation, stream, offset, length);
        new Uint8Array(into).set(read);
        worker.postMessage({ id, size: read.byteLength });
      } catch (error) { failure ??= { error }; worker.postMessage({ id, failed: true }); }
    });
    worker.on('error', fail);
    worker.on('exit', code => {
      signal?.removeEventListener('abort', abort);
      if (failure) reject(failure.error);
      else if (signal?.aborted) reject(signal.reason);
      else if (result) resolve(result);
      else reject(new Error('The compaction thread ended with code ' + code));
    });
    signal?.addEventListener('abort', abort);
    if (signal?.aborted) abort();
  });
}

/** The other side of `compactInThread`. */
export async function serveCompaction() {
  const { root, options } = workerData, calls = new Map(), controller = new AbortController();
  const spare = [];
  let last = 0;
  parentPort.on('message', ({ abort, id, size, failed }) => {
    if (abort) { controller.abort(new Error('The compaction step was cancelled')); return; }
    const { resolve, reject } = calls.get(id);
    calls.delete(id);
    if (failed) reject(new Error('A storage call failed')); else resolve(size);
  });
  const call = (message, transfer) => new Promise((resolve, reject) => {
    calls.set(++last, { resolve, reject });
    parentPort.postMessage({ id: last, ...message }, transfer);
  });
  const store = { async read(generation, stream, offset, length, memory = Buffer.allocUnsafeSlow(length)) {
    const at = spare.findIndex(buffer => buffer.byteLength >= length);
    const into = at < 0 ? new SharedArrayBuffer(Math.max(length, SHARED_BYTES)) : spare.splice(at, 1)[0];
    const size = await call({ generation, stream, offset, length, into });
    memory.set(new Uint8Array(into, 0, size)); spare.push(into);
    return size === memory.length ? memory : memory.subarray(0, size);
  } };
  const sink = { write(generation, stream, offset, bytes) {
    const copy = new Uint8Array(bytes);
    return call({ generation, stream, offset, bytes: copy }, [copy.buffer]);
  } };
  try { parentPort.postMessage({ result: await compactRuntime(root, store, { ...options, signal: controller.signal }, sink) }); }
  catch (error) { parentPort.postMessage({ error }); }
  parentPort.close();
}
