import { postingNameKey, type PostingName } from './postingFormat';
import { caseSensitivePostingPrefix, lowercasePostingText, appendPostingGrams } from './postingText';

const space = /\s/u;
const symbolCharacter = /^\p{S}$/u, anySymbol = /\p{S}/u;

function addNameTerms(terms: Set<string>, kind: string, text: string): void {
  terms.add(postingNameKey(kind, text));
  for (const token of text.split(/\s+/u)) if (token) terms.add('w|' + token);
  const chars = Array.from(text);
  appendPostingGrams(terms, chars, 2);
  appendPostingGrams(terms, chars, 3);
  for (const char of chars) if (symbolCharacter.test(char)) terms.add('g1|' + char);
}

/** Receives the characters `text.slice(start, end)` after a term prefix. Terms may repeat. */
export interface PostingTermSink {
  add(prefix: string, text: string, start: number, end: number, row: number): void;
}

/** The terms of `collectPostingTerms`, without a string for each of them. */
export function visitPostingTerms(
  names: readonly PostingName[], row: number,
  /** `postingNameKey(kind, '')` of each kind. */
  nameKeys: ReadonlyMap<string, string>, sink: PostingTermSink
): void {
  const folded = new Array<string>(names.length);
  for (let index = 0; index < names.length; index++) {
    const { text } = names[index]!;
    const lower = lowercasePostingText(text.normalize('NFC')), composed = lower.normalize('NFC');
    if (lower !== composed) {
      for (const term of collectPostingTerms(names, nameKeys)) sink.add('', term, 0, term.length, row);
      return;
    }
    folded[index] = composed.trim();
  }
  for (let index = 0; index < names.length; index++) {
    const text = folded[index]!;
    if (!text) continue;
    sink.add(nameKeys.get(names[index]!.kind)!, text, 0, text.length, row);
    const symbols = anySymbol.test(text);
    // Grams end after the character at `at` and start two or three characters earlier.
    for (let at = 0, last = -1, before = -1, word = 0; at < text.length;) {
      const code = text.codePointAt(at)!, end = at + (code > 0xffff ? 2 : 1);
      if (code === 32 || (code < 32 || code > 127) && space.test(text[at]!)) {
        if (word < at) sink.add('w|', text, word, at, row);
        word = end;
      } else if (end === text.length) sink.add('w|', text, word, end, row);
      if (last >= 0) sink.add('g2|', text, last, end, row);
      if (before >= 0) sink.add('g3|', text, before, end, row);
      if (symbols && symbolCharacter.test(text.slice(at, end))) sink.add('g1|', text, at, end, row);
      before = last;
      last = at;
      at = end;
    }
  }
}

/** Shared by both builders so each source contributes an ordinal only once per key. */
export function collectPostingTerms(
  names: readonly PostingName[], kinds: { has(kind: string): boolean }
): Set<string> {
  const terms = new Set<string>();
  for (const name of names) {
    if (!kinds.has(name.kind)) throw new Error('POSTING_UNKNOWN_NAME_KIND');
    const lower = lowercasePostingText(name.text.normalize('NFC'));
    const composed = lower.normalize('NFC');
    const text = composed.trim();
    if (!text) continue;
    addNameTerms(terms, name.kind, text);
    if (lower !== composed) {
      // Keep only the extra keys needed to nominate case-sensitive matches.
      const additional = new Set<string>();
      addNameTerms(additional, name.kind, lower.trim());
      for (const term of additional)
        if (!terms.has(term)) terms.add(caseSensitivePostingPrefix + term);
    }
  }
  return terms;
}
