// Length-bounded field positions. Counts and exact indexed lengths are inherited.
// BIC recurrence and leftmost minimal codes: https://pages.di.unipi.it/pibiri/papers/BIC.pdf
export const BOUNDED_POSITION_TAG = 39;
export const BOUNDED_POSITION_FORMAT = 'hybrid-document-groups-bounded-positions-v1';
export const POSITION_WORKSPACE_BYTES = 512;
export const MAX_POSITION_VALUES = 0xffffffff;
const CELLS = POSITION_WORKSPACE_BYTES / 4;
const MAX_BODY_BITS = MAX_POSITION_VALUES * 32;
function require(value, message) { if (!value) throw new Error(message); }
function uint32(value) { return Number.isInteger(value) && value >= 0 && value <= MAX_POSITION_VALUES; }
function bodyBits(value) { return Number.isSafeInteger(value) && value >= 0 && value <= MAX_BODY_BITS; }
function workspaceOkay(workspace) {
  require(workspace instanceof Uint32Array && workspace.length === CELLS &&
    workspace.byteOffset === 0 && workspace.buffer.byteLength === POSITION_WORKSPACE_BYTES,
    'Invalid bounded-position workspace');
}
export function createPositionWorkspace() { return new Uint32Array(CELLS); }
export function assertRowCounts(title, body, length) {
  require(uint32(title) && uint32(body) && uint32(length), 'Invalid position count or document length');
  require(title + body <= length, 'Position frequencies exceed total document length');
}
export function countPositionValues(counts) {
  require(counts && Number.isInteger(counts.length) && counts.length >= 2 &&
    counts.length <= 512 && counts.length % 2 === 0, 'Invalid inherited field counts');
  let total = 0;
  for (let i = 0; i < counts.length; i += 2) {
    const title = counts[i], body = counts[i + 1];
    require(uint32(title) && uint32(body) && (title || body), 'Invalid inherited posting frequencies');
    total += title + body;
    require(Number.isSafeInteger(total) && total <= MAX_POSITION_VALUES, 'Position offsets exceed uint32');
  }
  return total;
}
function sequenceBounds(points, start, count, length) {
  require(points && Number.isSafeInteger(points.length) && uint32(start) && uint32(count) &&
    uint32(length) && start + count <= points.length && start + count <= MAX_POSITION_VALUES,
    'Invalid position sequence extent');
  require(count <= length, 'Position frequency exceeds document length');
}
function push(workspace, top, start, count, low, high) {
  require(count > 0 && top + 4 <= CELLS, 'Bounded-position stack extent');
  workspace[top++] = start; workspace[top++] = count;
  workspace[top++] = low; workspace[top++] = high;
  return top;
}
function append(writer, value, width) {
  require(Number.isInteger(width) && width >= 0 && width <= 32 &&
    Number.isInteger(value) && value >= 0 && value < 2 ** width &&
    writer.bit + width <= writer.bodyBits, 'Bounded-position writer extent');
  while (width) {
    const within = writer.bit % 8, take = Math.min(8 - within, width);
    const remaining = width - take, high = Math.floor(value / 2 ** remaining);
    writer.bytes[1 + Math.floor(writer.bit / 8)] |= high << (8 - within - take);
    value %= 2 ** remaining; width = remaining; writer.bit += take;
  }
}
// The same resumable walk drives exact planning and writing. Validation remains
// ahead of dense shortcuts and censored losses; one work unit is one validated
// point or one recursion node, including nodes that need no encoded bits.
export function startPositionEncode(state, points, start, count, length, workspace,
  limit = Infinity, writer = null) {
  workspaceOkay(workspace); sequenceBounds(points, start, count, length);
  require(limit === Infinity || bodyBits(limit), 'Invalid position bit-count limit');
  if (writer) require(writer.values + count <= writer.expectedValues,
    'Position writer inherited count differs');
  state.points = points; state.start = start; state.count = count; state.length = length;
  state.workspace = workspace; state.limit = limit; state.writer = writer;
  state.scan = start; state.previous = -1; state.top = 0; state.bits = 0;
  state.validated = false; state.done = false; state.finished = false;
  return state;
}
export function stepPositionEncode(state, budget) {
  let work = 0;
  if (!state.validated) {
    const end = state.start + state.count;
    while (state.scan < end && work < budget) {
      const value = state.points[state.scan++];
      require(Number.isInteger(value) && value > state.previous && value < state.length,
        'Original positions must strictly increase within document length');
      state.previous = value; work++;
    }
    if (state.scan < end) { state.work = work; return false; }
    state.validated = true;
    if (!state.count || state.count === state.length || state.limit === 0) {
      state.work = work; state.done = true; return true;
    }
    state.top = push(state.workspace, 0, state.start, state.count, 0, state.length - 1);
  }
  const workspace = state.workspace;
  while (state.top && work < budget) {
    const high = workspace[--state.top], low = workspace[--state.top];
    const size = workspace[--state.top], begin = workspace[--state.top], span = high - low + 1;
    work++;
    require(span >= size, 'Invalid bounded-position universe');
    if (span === size) continue;
    const middle = Math.floor(size / 2), at = begin + middle;
    const minimum = low + middle, range = span - size + 1, value = state.points[at] - minimum;
    require(range >= 1 && range <= MAX_POSITION_VALUES && value >= 0 && value < range,
      'Position residual outside bounded universe');
    const width = 31 - Math.clz32(range), threshold = 2 ** (width + 1) - range;
    const short = value < threshold, used = width + (short ? 0 : 1);
    if (state.writer) append(state.writer, short ? value : value + threshold, used);
    state.bits += used;
    if (state.bits >= state.limit) {
      state.bits = state.limit; state.work = work; state.done = true; return true;
    }
    const pivot = state.points[at], right = size - middle - 1;
    if (right) state.top = push(workspace, state.top, at + 1, right, pivot + 1, high);
    if (middle) state.top = push(workspace, state.top, begin, middle, low, pivot - 1);
  }
  state.work = work; state.done = state.top === 0;
  return state.done;
}
export function finishPositionEncode(state) {
  require(state.done && !state.finished, 'Incomplete position encoding walk');
  state.finished = true;
  if (state.writer) state.writer.values += state.count;
  return state.bits;
}
export function countSequenceBits(points, start, count, length, workspace, stopAtBits = Infinity) {
  const state = startPositionEncode({}, points, start, count, length, workspace, stopAtBits);
  stepPositionEncode(state, Infinity);
  return finishPositionEncode(state);
}
export function positionLossBitLimit(oldBytes) {
  require(uint32(oldBytes), 'Invalid original position byte extent');
  // Strict winning B satisfies B <= 8*(oldBytes-2).
  return oldBytes <= 1 ? 0 : 8 * (oldBytes - 2) + 1;
}
export function planPositionBytes(oldBytes, bits, complete = true) {
  require(uint32(oldBytes) && bodyBits(bits) && typeof complete === 'boolean', 'Invalid bounded-position plan');
  const forced = 1 + Math.ceil(bits / 8);
  require(complete || forced >= oldBytes, 'Censored plan has not proved a loss');
  const selected = complete && forced < oldBytes;
  return { selected, chosenBytes: selected ? forced : oldBytes, complete,
    forcedNewBytes: complete ? forced : null, forcedNewBytesLowerBound: forced,
    bodyBits: complete ? bits : null, bodyBitsLowerBound: bits };
}
export function choosePositionPayload(original, candidate) {
  require(original instanceof Uint8Array && candidate instanceof Uint8Array &&
    candidate.length > 0 && candidate[0] === BOUNDED_POSITION_TAG, 'Invalid position payload choice');
  return candidate.length < original.length ? candidate : original;
}
export function createPositionWriter(bits, values, allocate = size => Buffer.allocUnsafeSlow(size)) {
  require(bodyBits(bits) && uint32(values) && bits <= values * 32 && typeof allocate === 'function',
    'Invalid position writer plan');
  const size = 1 + Math.ceil(bits / 8), bytes = allocate(size);
  require(bytes instanceof Uint8Array && bytes.length === size, 'Position writer allocation differs');
  bytes.fill(0); bytes[0] = BOUNDED_POSITION_TAG;
  return { bytes, bodyBits: bits, bit: 0, expectedValues: values, values: 0 };
}
export function writePositionSequence(writer, points, start, count, length, workspace) {
  require(writer && uint32(count), 'Position writer inherited count differs');
  const state = startPositionEncode({}, points, start, count, length, workspace, Infinity, writer);
  stepPositionEncode(state, Infinity);
  return finishPositionEncode(state);
}
export function finishPositionWriter(writer) {
  require(writer.bit === writer.bodyBits && writer.values === writer.expectedValues,
    'Position writer did not consume its plan');
  return writer.bytes;
}
function take(reader, width) {
  require(Number.isInteger(width) && width >= 0 && width <= 32 &&
    reader.bit + width <= (reader.bytes.length - 1) * 8, 'Truncated bounded-position bits');
  let value = 0;
  while (width) {
    const within = reader.bit % 8, count = Math.min(8 - within, width);
    const byte = reader.bytes[1 + Math.floor(reader.bit / 8)];
    const part = (byte >> (8 - within - count)) & (2 ** count - 1);
    value = value * 2 ** count + part; reader.bit += count; width -= count;
  }
  return value;
}
export function createPositionReader(bytes, values) {
  require(bytes instanceof Uint8Array && bytes.length > 0 &&
    bytes[0] === BOUNDED_POSITION_TAG && uint32(values), 'Invalid bounded-position payload');
  // Keep the exact immutable view across caller scalar-length awaits; no copy or store.
  return { bytes, bit: 0, expectedValues: values, values: 0 };
}
export function startPositionDecode(state, reader, output, start, count, length, workspace, readBits = take, rootDelta) {
  workspaceOkay(workspace);
  if (output === undefined) {
    require(start === 0 && uint32(count) && uint32(length) && count <= length,
      'Invalid skipped position sequence extent');
  } else {
    sequenceBounds(output, start, count, length);
    require(output instanceof Uint32Array, 'Invalid position output');
  }
  require(reader.values + count <= reader.expectedValues, 'Position reader inherited count differs');
  state.rootDelta = rootDelta;
  state.readBits = readBits;
  state.reader = reader; state.output = output; state.workspace = workspace; state.count = count;
  state.top = count ? push(workspace, 0, start, count, 0, length - 1) : 0;
  state.forcedAt = 0; state.forcedEnd = 0; state.forcedValue = 0;
  state.done = count === 0; state.finished = false;
  return state;
}
// Forced runs also consume work units. A very long zero-bit sequence must not
// bypass the asynchronous caller's cancellation/yield boundary.
export function stepPositionDecode(state, budget) {
  let work = 0;
  const workspace = state.workspace, output = state.output;
  while (work < budget) {
    if (output === undefined) {
      const skipped = Math.min(state.forcedEnd - state.forcedAt, budget - work);
      state.forcedAt += skipped; state.forcedValue += skipped; work += skipped;
    } else while (state.forcedAt < state.forcedEnd && work < budget) {
      output[state.forcedAt++] = state.forcedValue++; work++;
    }
    if (state.forcedAt < state.forcedEnd) { state.work = work; return false; }
    if (!state.top) { state.work = work; state.done = true; return true; }
    if (work === budget) break;
    const high = workspace[--state.top], low = workspace[--state.top];
    const size = workspace[--state.top], begin = workspace[--state.top], span = high - low + 1;
    work++;
    require(span >= size, 'Invalid bounded-position universe');
    if (span === size) {
      state.forcedAt = begin; state.forcedEnd = begin + size; state.forcedValue = low;
      continue;
    }
    const middle = Math.floor(size / 2), at = begin + middle;
    const minimum = low + middle, range = span - size + 1;
    require(range >= 1 && range <= MAX_POSITION_VALUES, 'Invalid bounded-position range');
    let residual = size === state.count ? state.rootDelta : undefined;
    if (residual === undefined) {
      const width = 31 - Math.clz32(range), threshold = 2 ** (width + 1) - range;
      const prefix = state.readBits(state.reader, width);
      residual = prefix < threshold ? prefix : 2 * prefix + state.readBits(state.reader, 1) - threshold;
    }
    require(residual >= 0 && residual < range, 'Invalid bounded-position residual');
    const pivot = minimum + residual;
    if (output !== undefined) output[at] = pivot;
    const right = size - middle - 1;
    if (right) state.top = push(workspace, state.top, at + 1, right, pivot + 1, high);
    if (middle) state.top = push(workspace, state.top, begin, middle, low, pivot - 1);
  }
  state.work = work; state.done = state.top === 0 && state.forcedAt === state.forcedEnd;
  return state.done;
}
export function finishPositionDecode(state) {
  require(state.done && !state.finished, 'Incomplete position decoding walk');
  state.reader.values += state.count; state.finished = true;
}
export function readPositionSequence(reader, output, start, count, length, workspace) {
  const state = startPositionDecode({}, reader, output, start, count, length, workspace);
  stepPositionDecode(state, Infinity); finishPositionDecode(state);
}
export function finishPositionReader(reader) {
  require(reader.values === reader.expectedValues, 'Position reader did not consume inherited counts');
  require(1 + Math.ceil(reader.bit / 8) === reader.bytes.length, 'Trailing bounded-position bytes');
  const remainder = reader.bit % 8;
  if (remainder)
    require((reader.bytes[reader.bytes.length - 1] & (2 ** (8 - remainder) - 1)) === 0,
      'Nonzero bounded-position padding');
  return reader.bit;
}
// Exact growth avoids rounding a valid C above a native limit. The injected allocator
// permits finite resource-failure checks; all scratch remains unpublished until success.
export function preparePositionScratch(scratch, counts, allocate = size => new Uint32Array(size)) {
  const count = countPositionValues(counts);
  require(scratch && typeof allocate === 'function', 'Invalid position scratch owner');
  const points = scratch.points instanceof Uint32Array && scratch.points.length >= count
    ? scratch.points : allocate(count);
  const offsets = scratch.offsets instanceof Uint32Array && scratch.offsets.length >= counts.length + 1
    ? scratch.offsets : allocate(counts.length + 1);
  require(points instanceof Uint32Array && points.length >= count &&
    offsets instanceof Uint32Array && offsets.length >= counts.length + 1,
    'Position scratch allocation differs');
  let at = 0; offsets[0] = 0;
  for (let i = 0; i < counts.length; i++) { at += counts[i]; offsets[i + 1] = at; }
  scratch.points = points; scratch.offsets = offsets;
  return count;
}
