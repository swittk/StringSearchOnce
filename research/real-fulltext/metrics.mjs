// MIRACL judgments are binary. Denominators include omitted relevant documents.
export function queryMetrics(query, ids) {
  const seen = new Set(); for (const id of ids) { if (seen.has(id)) throw new Error('Duplicate retrieved ID'); seen.add(id); }
  let hits10 = 0, hits100 = 0, dcg = 0, reciprocal = 0, unjudged10 = 0;
  for (let rank = 0; rank < Math.min(100, ids.length); rank++) {
    const grade = query.qrels[ids[rank]];
    if (grade > 0) {
      hits100++;
      if (rank < 10) { hits10++; dcg += 1 / Math.log2(rank + 2); if (!reciprocal) reciprocal = 1 / (rank + 1); }
    }
    if (rank < 10 && grade === undefined) unjudged10++;
  }
  let ideal = 0; for (let i = 0; i < Math.min(10, query.originalRelevant); i++) ideal += 1 / Math.log2(i + 2);
  return { ndcg10: ideal ? dcg / ideal : 0, recall100: query.originalRelevant ? hits100 / query.originalRelevant : 0,
    mrr10: reciprocal, precision10: hits10 / 10, unjudged10: unjudged10 / 10,
    retrieved: ids.length, zeroHit: ids.length === 0, zeroRelevant: query.originalRelevant === 0 };
}
export function summarizeMetrics(samples) {
  const result = { queries: samples.length, ndcg10: 0, recall100: 0, mrr10: 0, precision10: 0, unjudged10: 0, zeroHitQueries: 0, zeroRelevantQueries: 0 };
  for (const sample of samples) {
    for (const name of ['ndcg10', 'recall100', 'mrr10', 'precision10', 'unjudged10']) result[name] += sample.metrics[name];
    result.zeroHitQueries += Number(sample.metrics.zeroHit); result.zeroRelevantQueries += Number(sample.metrics.zeroRelevant);
  }
  for (const name of ['ndcg10', 'recall100', 'mrr10', 'precision10', 'unjudged10']) result[name] /= samples.length || 1;
  return result;
}
