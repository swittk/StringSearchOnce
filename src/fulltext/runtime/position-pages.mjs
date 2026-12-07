import { PAGE_BYTES } from './paged-storage.mjs';

export const POSITION_PAGE_ENCODING = 'raw-deflate-pages-v1';
export const POSITION_FILE = 'postings.positions';
const assert = (ok, message) => { if (!ok) throw new Error(message); };

/** Physical file pins remain physical. Only descriptor/range addressing uses
 * the explicitly pinned logical stream behind this optional transport. */
export function positionPageRecord(manifest) {
  const profile = manifest.positionPages;
  if (profile === undefined) return;
  assert(profile.encoding === POSITION_PAGE_ENCODING && profile.pageBytes === PAGE_BYTES &&
    Number.isSafeInteger(profile.logical.bytes) && profile.logical.bytes >= 0 &&
    typeof profile.logical.sha256 === 'string' && /^[a-f0-9]{64}$/.test(profile.logical.sha256) &&
    Number.isSafeInteger(profile.firstSlot) && profile.firstSlot >= 0 &&
    profile.pageCount === Math.ceil(profile.logical.bytes / PAGE_BYTES),
  'Unexpected position page profile');
  let metadataSlots = 0;
  for (const section of manifest.metadata) if (section.pageCount)
    metadataSlots = Math.max(metadataSlots, section.firstSlot + section.pageCount);
  const end = (profile.firstSlot + profile.pageCount) * 16;
  assert(profile.firstSlot === metadataSlots && Number.isSafeInteger(end) &&
    end === manifest.directory.bytes &&
    manifest.streams.positions.bytes <= profile.logical.bytes &&
    (profile.pageCount ? manifest.streams.positions.bytes >= profile.pageCount : manifest.streams.positions.bytes === 0),
  'Position page directory or physical extent differs');
  return { name: POSITION_FILE, firstSlot: profile.firstSlot, pageCount: profile.pageCount,
    decodedBytes: profile.logical.bytes, storedBytes: manifest.streams.positions.bytes,
    payloadFile: POSITION_FILE, fixedPages: true };
}
