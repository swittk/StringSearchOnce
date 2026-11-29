import java.io.*;
import java.nio.charset.StandardCharsets;
import java.nio.file.*;
import java.util.*;
import org.apache.lucene.analysis.core.WhitespaceAnalyzer;
import org.apache.lucene.document.*;
import org.apache.lucene.index.*;
import org.apache.lucene.search.*;
import org.apache.lucene.search.similarities.BM25Similarity;
import org.apache.lucene.queries.spans.*;
import org.apache.lucene.store.*;

public class LuceneRun {
  record Row(String id, String title, String body, int topic, int secondary) {}
  record Request(String name, String mode, int slop, int edits, int relevant, String[] terms) {}
  static String decode(String text) { return new String(Base64.getDecoder().decode(text), StandardCharsets.UTF_8); }
  static String json(String text) { return "\"" + text.replace("\\", "\\\\").replace("\"", "\\\"") + "\""; }
  static Query fieldQuery(Request request, String field) {
    if (request.mode.equals("phrase")) {
      PhraseQuery.Builder phrase = new PhraseQuery.Builder();
      for (int i = 0; i < request.terms.length; i++) phrase.add(new Term(field, request.terms[i]), i);
      return phrase.build();
    }
    SpanQuery[] spans = new SpanQuery[request.terms.length];
    for (int i = 0; i < spans.length; i++) spans[i] = new SpanTermQuery(new Term(field, request.terms[i]));
    return new SpanNearQuery(spans, request.slop, true);
  }
  static Query query(Request request) {
    if (request.mode.equals("phrase") || request.mode.equals("near")) {
      BooleanQuery.Builder result = new BooleanQuery.Builder();
      result.add(new BoostQuery(fieldQuery(request, "title"), 3), BooleanClause.Occur.SHOULD);
      result.add(fieldQuery(request, "body"), BooleanClause.Occur.SHOULD);
      return result.build();
    }
    BooleanQuery.Builder result = new BooleanQuery.Builder();
    for (String word : new LinkedHashSet<>(List.of(request.terms))) {
      BooleanQuery.Builder term = new BooleanQuery.Builder();
      for (String field : List.of("title", "body")) {
        Query q = request.edits > 0 ? new FuzzyQuery(new Term(field, word), request.edits, 0, 32, true) : new TermQuery(new Term(field, word));
        term.add(field.equals("title") ? new BoostQuery(q, 3) : q, BooleanClause.Occur.SHOULD);
      }
      result.add(term.build(), request.mode.equals("or") ? BooleanClause.Occur.SHOULD : BooleanClause.Occur.MUST);
    }
    return result.build();
  }
  public static void main(String[] args) throws Exception {
    List<Row> rows = new ArrayList<>();
    for (String line : Files.readAllLines(Path.of(args[0]))) {
      String[] parts = line.split("\t", -1);
      rows.add(new Row(parts[0], decode(parts[1]), decode(parts[2]), Integer.parseInt(parts[3]), Integer.parseInt(parts[4])));
    }
    List<Request> requests = new ArrayList<>();
    for (String line : Files.readAllLines(Path.of(args[1]))) {
      String[] parts = line.split("\t", -1);
      requests.add(new Request(parts[0], parts[1], Integer.parseInt(parts[2]), Integer.parseInt(parts[3]), Integer.parseInt(parts[4]), decode(parts[5]).split(" ")));
    }
    Path indexPath = Path.of(args[2]);
    long start = System.nanoTime();
    try (Directory directory = FSDirectory.open(indexPath);
         IndexWriter writer = new IndexWriter(directory, new IndexWriterConfig(new WhitespaceAnalyzer())
           .setOpenMode(IndexWriterConfig.OpenMode.CREATE).setSimilarity(new BM25Similarity()))) {
      for (Row row : rows) {
        Document document = new Document();
        document.add(new StoredField("id", row.id));
        document.add(new TextField("title", row.title, Field.Store.NO));
        document.add(new TextField("body", row.body, Field.Store.NO));
        writer.addDocument(document);
      }
      writer.forceMerge(1); writer.commit();
    }
    double buildMs = (System.nanoTime() - start) / 1e6;
    long bytes = 0;
    try (var stream = Files.walk(indexPath)) {
      for (Path path : stream.filter(Files::isRegularFile).toList()) bytes += Files.size(path);
    }
    StringBuilder samples = new StringBuilder("[");
    boolean first = true;
    for (Request request : requests) {
      long opened = System.nanoTime();
      try (Directory directory = FSDirectory.open(indexPath); DirectoryReader reader = DirectoryReader.open(directory)) {
        double openMs = (System.nanoTime() - opened) / 1e6;
        IndexSearcher searcher = new IndexSearcher(reader);
        searcher.setSimilarity(new BM25Similarity());
        for (int repetition = 0; repetition < 4; repetition++) {
          start = System.nanoTime();
          TopDocs hits = searcher.search(query(request), 10);
          List<String> ids = new ArrayList<>();
          int relevant = 0;
          double dcg = 0, ideal = 0;
          for (int i = 0; i < 10; i++) {
            int grade = 0;
            if (i < hits.scoreDocs.length) {
              String id = searcher.storedFields().document(hits.scoreDocs[i].doc).get("id");
              ids.add(id);
              Row row = rows.get(Integer.parseInt(id) - 1);
              grade = row.topic == request.relevant ? 3 : row.secondary == request.relevant ? 1 : 0;
              if (grade == 3) relevant++;
            }
            dcg += (Math.pow(2, grade) - 1) / (Math.log(i + 2) / Math.log(2));
            ideal += 7 / (Math.log(i + 2) / Math.log(2));
          }
          double elapsedMs = (System.nanoTime() - start) / 1e6;
          if (!first) samples.append(",");
          first = false;
          samples.append("{\"query\":").append(json(request.name))
            .append(",\"state\":").append(json(repetition == 0 ? "fresh-reader" : "warm-repeat"))
            .append(",\"repetition\":").append(repetition).append(",\"elapsedMs\":").append(elapsedMs)
            .append(",\"openMs\":").append(repetition == 0 ? openMs : 0)
            .append(",\"hits\":").append(ids.size()).append(",\"reportedTotalHits\":").append(hits.totalHits.value)
            .append(",\"totalHitsRelation\":").append(json(hits.totalHits.relation.toString())).append(",\"ids\":[");
          for (int i = 0; i < ids.size(); i++) { if (i > 0) samples.append(","); samples.append(json(ids.get(i))); }
          samples.append("]");
          if (request.relevant >= 0) samples.append(",\"quality\":{\"precisionAt10\":").append(relevant / 10.0)
            .append(",\"ndcgAt10\":").append(dcg / ideal).append("}");
          samples.append("}");
        }
      }
    }
    samples.append("]");
    String result = "{\"lucene\":\"9.12.0\",\"java\":" + json(System.getProperty("java.version")) +
      ",\"count\":" + rows.size() + ",\"bytes\":" + bytes + ",\"buildMs\":" + buildMs +
      ",\"retainedHeapBytes\":" + (Runtime.getRuntime().totalMemory() - Runtime.getRuntime().freeMemory()) +
      ",\"samples\":" + samples + "}\n";
    Files.writeString(Path.of(args[3]), result);
    System.out.println("{\"count\":" + rows.size() + ",\"bytes\":" + bytes + ",\"buildMs\":" + buildMs + "}");
  }
}
