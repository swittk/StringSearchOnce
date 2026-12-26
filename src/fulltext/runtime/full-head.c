// Optional CPU-only decoder for a complete 256-row hybrid postings head.
// Freestanding wasm32, one fixed page, no imports, no retained host pointers.
// All failure returns leave output private; the JS codec owns diagnostics.
typedef unsigned char byte;
typedef unsigned int u32;
typedef unsigned long long u64;
#define MAX32 0xffffffffu
#define REQUIRE(condition) do { if (!(condition)) return 0; } while (0)
// An opening instance needs 8192 output words. A search instance
// needs just 256. Its remaining ordinal storage can hold three more
// immutable posting pages. Access the entire object through unsigned
// chars, keeping all speculative eight-byte loads inside the object.
static struct {
  byte encoded[18432 + 8];
  u32 frequencies[512];
  u32 ordinals[8192];
} workspace;
#define input ((byte *)&workspace)
#define docs workspace.ordinals
#define counts workspace.frequencies
#define MEMBER_AT(field) __builtin_offsetof(__typeof__(workspace), field)
#define EXTRA_START (MEMBER_AT(ordinals) + 256u * sizeof(u32))
#define EXTRA_END (EXTRA_START + 3u * 8192u)
_Static_assert(MEMBER_AT(ordinals) == MEMBER_AT(frequencies) + 2048, "unexpected column padding");
_Static_assert(MEMBER_AT(frequencies) >= 18432 + 8, "missing input padding");
_Static_assert(EXTRA_END + 8 <= sizeof(workspace), "missing extra input padding");
u32 head_input(void) { return (u32)input; }
u32 head_docs(void) { return (u32)docs; }
u32 head_counts(void) { return (u32)counts; }

typedef struct { u32 at, end; } Reader;
static int varint(Reader *r, u32 *out) {
  u32 n = 0;
  for (u32 shift = 0; shift <= 28; shift += 7) {
    REQUIRE(r->at < r->end);
    u32 b = input[r->at++];
    REQUIRE(shift != 28 || b <= 15);
    n |= (b & 127u) << shift;
    if (!(b & 128u)) {
      REQUIRE(!shift || b);
      *out = n; return 1;
    }
  }
  return 0;
}

// Unaligned little-endian loads stay inside private storage. Every caller
// checks the logical bit extent; masking discards bytes beyond that extent.
static inline u32 peek(u32 bit) {
  u64 word;
  __builtin_memcpy(&word, input + (bit >> 3), 8);
  return (u32)(word >> (bit & 7));
}
static inline u32 mask(u32 width) { return (u32)((1ull << width) - 1); }
static int align(Reader *r, u32 bit) {
  u32 used = bit & 7;
  REQUIRE(!used || !(input[bit >> 3] >> used));
  r->at = (bit + 7) >> 3;
  return 1;
}

static int rice(Reader *r, u32 *dst, u32 n, u32 stride) {
  REQUIRE(r->at < r->end);
  u32 width = input[r->at++];
  REQUIRE(width <= 31);
  u32 bit = r->at * 8, end = r->end * 8;
  const u32 remainder = mask(width);
  for (u32 i = 0; i < n; i++) {
    u32 q = 0;
    for (;;) {
      REQUIRE(bit < end);
      const u32 word = peek(bit);
      if (!word) { bit += 32; q += 32; continue; }
      const u32 zeros = __builtin_ctz(word);
      bit += zeros + 1; q += zeros;
      REQUIRE(q <= (MAX32 >> width) && bit + width <= end);
      // The quotient terminator and a short remainder usually share
      // the same word. Shift by at most 31, even for a zero width.
      const u32 tail = !width ? 0 : zeros + 1 + width <= 32
        ? word >> (zeros + 1) : peek(bit);
      dst[i * stride] = (q << width) | (tail & remainder);
      bit += width;
      break;
    }
  }
  return align(r, bit);
}
static int packed(Reader *r, u32 *dst, u32 n, u32 stride, u32 width) {
  u32 bit = 8 * r->at;
  REQUIRE(bit + width * n <= 8 * r->end);
  const u32 low = mask(width);
  // Input begins on a byte boundary. Each group of eight small
  // integers consumes exactly width bytes, so the next load is also
  // byte aligned. The input has eight private padding bytes and the
  // logical extent above covers every bit that reaches the output.
  u32 i = 0;
  if (width <= 8) {
    for (; i + 8 <= n; i += 8, bit += 8 * width) {
      u64 word;
      __builtin_memcpy(&word, input + (bit >> 3), 8);
      // Four codes use at most 32 bits. Extract the second set
      // before shifting the first, including the zero-width case.
      u32 left = (u32)word, right = (u32)(word >> (4 * width));
      for (u32 j = 0; j < 4; j++) {
        dst[(i + j) * stride] = left & low;
        dst[(i + j + 4) * stride] = right & low;
        left >>= width;
        right >>= width;
      }
    }
  }
  for (; i < n; i++, bit += width)
    dst[i * stride] = peek(bit) & low;
  return align(r, bit);
}
static int patched(Reader *r, u32 *dst, u32 n, u32 stride) {
  REQUIRE(r->at + 2 <= r->end);
  const u32 width = input[r->at++], exceptions = input[r->at++];
  REQUIRE(width <= 31 && exceptions && exceptions <= n);
  REQUIRE(packed(r, dst, n, stride, width));
  u32 next = 0;
  for (u32 i = 0; i < exceptions; i++) {
    u32 gap, high;
    REQUIRE(varint(r, &gap) && gap < n - next);
    next += gap;
    REQUIRE(varint(r, &high) && high && high <= (MAX32 >> width));
    dst[next * stride] |= high << width;
    next++;
  }
  return 1;
}
static int integers(Reader *r, u32 *dst, u32 total, u32 stride) {
  for (u32 start = 0; start < total; start += 128) {
    u32 n = total - start;
    if (n > 128) n = 128;
    REQUIRE(r->at < r->end);
    u32 tag = input[r->at++], *out = dst + stride * start;
    if (!tag) {
      u32 value;
      REQUIRE(varint(r, &value));
      for (u32 i = 0; i < n; i++) out[i * stride] = value;
    } else if (tag == 1) {
      for (u32 i = 0; i < n; i++) REQUIRE(varint(r, out + i * stride));
    } else if (tag <= 33) {
      REQUIRE(packed(r, out, n, stride, tag - 1));
    } else if (tag == 34) {
      REQUIRE(patched(r, out, n, stride));
    } else {
      REQUIRE(tag == 35 && rice(r, out, n, stride));
    }
  }
  return 1;
}

// Exactly 254 interior rows at the root, so depth is at most eight.
static int tree(u32 *bit, u32 limit, u32 start, u32 count, u32 low, u32 high) {
  if (!count) return 1;
  REQUIRE(high >= low && high - low >= count - 1);
  u32 range = high - low - (count - 1);
  if (!range) {
    for (u32 i = 0; i < count; i++) docs[start + i] = low + i;
    return 1;
  }
  u32 middle = count >> 1, width = 32 - __builtin_clz(range);
  REQUIRE(*bit + width <= limit);
  u32 value = peek(*bit) & mask(width);
  REQUIRE(value <= range);
  *bit += width;
  const u32 point = low + middle + value;
  docs[start + middle] = point;
  if (count == 1) return 1;
  // In a three-row interval the split leaves one value per side.
  // Both codes fit 56 bits even when the first bit is not aligned.
  if (count == 3 && width <= 28) {
    const u32 room = range - value;
    const u32 left = value ? 32 - __builtin_clz(value) : 0;
    const u32 right = room ? 32 - __builtin_clz(room) : 0;
    REQUIRE(*bit + left + right <= limit);
    u64 word;
    __builtin_memcpy(&word, input + (*bit >> 3), 8);
    word >>= *bit & 7;
    const u32 a = (u32)word & mask(left);
    const u32 b = (u32)(word >> left) & mask(right);
    REQUIRE(a <= value && b <= room);
    docs[start] = low + a;
    docs[start + 2] = point + 1 + b;
    *bit += left + right;
    return 1;
  }
  return tree(bit, limit, start, middle, low, point - 1) &&
    tree(bit, limit, start + middle + 1, count - middle - 1, point + 1, high);
}

// The input may contain neighboring heads. Every codec uses the selected
// absolute end, including the terminal alignment and exact-size checks.
int decode_head(u32 size, u32 first, u32 last, u32 at) {
  REQUIRE(size <= 8192 && last >= first && last - first >= 255);
  REQUIRE(at <= 18432 - size || (at >= EXTRA_START && at <= EXTRA_END - size));
  const u32 end = at + size;
  Reader r = {at, end};
  u32 count;
  REQUIRE(varint(&r, &count) && count == 256 && r.at < end);
  docs[0] = first;
  if (input[r.at] == 36) {
    u32 bit = (++r.at) * 8;
    docs[255] = last;
    REQUIRE(tree(&bit, end * 8, 1, 254, first + 1, last - 1) && align(&r, bit));
  } else {
    REQUIRE(integers(&r, docs + 1, 255, 1));
    u32 prev = first;
    for (u32 i = 1; i < 256; i++) {
      REQUIRE(docs[i] < MAX32 - prev);
      prev += docs[i] + 1; docs[i] = prev;
    }
    REQUIRE(prev == last);
  }
  REQUIRE(integers(&r, counts, 256, 2) && integers(&r, counts + 1, 256, 2));
  REQUIRE(r.at == end);
  for (u32 i = 0; i < 512; i += 2) REQUIRE(counts[i] || counts[i + 1]);
  return 1;
}

// Opening uses the same fixed memory for up to 32 consecutive pages.
// For a group the host copies absolute uint32 directory endpoints into
// counts. Publish totals only once every independent extent is consumed.
int decode_lengths(u32 size, u32 rows) {
  REQUIRE(rows && rows <= 16384 && size <= 18432 && size >= rows && size <= 6 * rows);
  const u32 pages = (rows + 511) / 512;
  const u32 base = pages == 1 ? 0 : counts[0];
  if (pages > 1) REQUIRE(base <= MAX32 - size && counts[pages] == base + size);
  byte *out = (byte *)docs;
  u32 exceptions = 0, overflows = 0, maximum = 0, start = 0;
  // At most 16384 primary bytes sum to 4177920. Accumulate only
  // the variable-width suffixes in 64 bits inside the row loop.
  u32 primary = 0;
  u64 sum = 0;
  for (u32 page = 0; page < pages; page++) {
    const u32 first = page * 512;
    const u32 n = rows - first < 512 ? rows - first : 512;
    const u32 end = pages == 1 ? size : counts[page + 1] - base;
    REQUIRE(end <= size && end >= start + n && end - start <= n * 6);
    Reader r = {start + n, end};
    for (u32 i = 0; i < n; i++) {
      u32 value = input[start + i];
      primary += value;
      if (value == 255) {
        u32 extra;
        REQUIRE(varint(&r, &extra) && extra <= MAX32 - 255);
        value += extra; sum += extra; exceptions++;
      }
      if (value > maximum) maximum = value;
      if (value >= 65535) { value = 65535; overflows++; }
      out[2 * (first + i)] = (byte)value;
      out[2 * (first + i) + 1] = (byte)(value >> 8);
    }
    REQUIRE(r.at == end);
    start = end;
  }
  sum += primary;
  counts[0] = exceptions; counts[1] = overflows; counts[2] = maximum;
  counts[3] = (u32)sum; counts[4] = (u32)(sum >> 32);
  return 1;
}
