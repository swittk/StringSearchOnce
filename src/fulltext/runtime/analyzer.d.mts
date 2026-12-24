import type { FullTextAnalyzer } from '../../fulltext';
export function compileAnalyzer(profile: FullTextAnalyzer): (text: string) => string[];
export function compileBatchAnalyzer(profile: FullTextAnalyzer): (texts: readonly string[]) => string[][];
