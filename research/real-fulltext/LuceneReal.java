import java.io.*;
import java.lang.management.ManagementFactory;
import java.nio.charset.StandardCharsets;
import java.nio.file.*;
import java.util.*;
import org.apache.lucene.analysis.TokenStream;
import org.apache.lucene.analysis.core.WhitespaceAnalyzer;
import org.apache.lucene.analysis.tokenattributes.*;
import org.apache.lucene.document.*;
import org.apache.lucene.index.*;
import org.apache.lucene.search.*;
import org.apache.lucene.search.similarities.BM25Similarity;
import org.apache.lucene.store.*;
import org.apache.lucene.util.BytesRef;

/** Research comparator: a combined field consumes persisted tokens verbatim. */
public final class LuceneReal {
  static final String SEPARATOR = "\u001f";
  static final Sort ORDER = new Sort(SortField.FIELD_SCORE, new SortField("id", SortField.Type.STRING));
  record Request(String id, String[] terms) {}
  static String decode(String value) { return new String(Base64.getDecoder().decode(value), StandardCharsets.UTF_8); }
  static String[] tokens(String value) { return value.isEmpty() ? new String[0] : value.split(SEPARATOR, -1); }
  static long cpu() {
    return ((com.sun.management.OperatingSystemMXBean)ManagementFactory.getOperatingSystemMXBean()).getProcessCpuTime();
  }
  static double millis(long start) { return (System.nanoTime() - start) / 1e6; }
  static Map<String,Object> object(Object... values) {
    Map<String,Object> result = new LinkedHashMap<>();
    for (int i = 0; i < values.length; i += 2) result.put((String)values[i], values[i + 1]);
    return result;
  }
  static String json(Object value) {
    if (value == null) return "null";
    if (value instanceof String text) {
      StringBuilder result = new StringBuilder("\"");
      for (int i = 0; i < text.length(); i++) {
        char c = text.charAt(i);
        if (c == '"' || c == '\\') result.append('\\').append(c);
        else if (c < 32) result.append(String.format("\\u%04x", (int)c));
        else result.append(c);
      }
      return result.append('"').toString();
    }
    if (value instanceof Number || value instanceof Boolean) return value.toString();
    if (value instanceof Map<?,?> map) {
      StringJoiner result = new StringJoiner(",", "{", "}");
      for (var entry : map.entrySet()) result.add(json(entry.getKey().toString()) + ":" + json(entry.getValue()));
      return result.toString();
    }
    if (value instanceof Collection<?> list) {
      StringJoiner result = new StringJoiner(",", "[", "]");
      for (Object item : list) result.add(json(item));
      return result.toString();
    }
    throw new IllegalArgumentException("Unsupported JSON value " + value.getClass());
  }
  static Map<String,Object> memory() throws IOException {
    Map<String,Object> result = object("usedHeapBytes", Runtime.getRuntime().totalMemory() - Runtime.getRuntime().freeMemory(),
      "maxHeapBytes", Runtime.getRuntime().maxMemory());
    Path status = Path.of("/proc/self/status");
    if (Files.exists(status)) for (String line : Files.readAllLines(status)) {
      if (line.startsWith("VmHWM:")) result.put("peakRssKiB", Long.parseLong(line.substring(6).trim().split("\\s+")[0]));
      if (line.startsWith("VmRSS:")) result.put("rssKiB", Long.parseLong(line.substring(6).trim().split("\\s+")[0]));
    }
    return result;
  }
  static long bytes(Path path) throws IOException {
    try (var files = Files.walk(path)) {
      long result = 0;
      for (Path file : files.filter(Files::isRegularFile).toList()) result += Files.size(file);
      return result;
    }
  }
  /** Token attributes preserve exact term text and one position per saved token. */
  static final class SavedTokens extends TokenStream {
    final String[] values;
    final CharTermAttribute term = addAttribute(CharTermAttribute.class);
    final PositionIncrementAttribute increment = addAttribute(PositionIncrementAttribute.class);
    final OffsetAttribute offsets = addAttribute(OffsetAttribute.class);
    int position, offset;
    SavedTokens(String[] values) { this.values = values; }
    @Override public void reset() throws IOException { super.reset(); position = 0; offset = 0; }
    @Override public boolean incrementToken() {
      if (position == values.length) return false;
      clearAttributes(); String value = values[position++];
      term.append(value); increment.setPositionIncrement(1);
      offsets.setOffset(offset, offset + value.length()); offset += value.length() + 1;
      return true;
    }
    @Override public void end() throws IOException { super.end(); offsets.setOffset(offset, offset); }
  }
  static Map<String,Object> build(Path corpus, Path index, double ramBuffer) throws Exception {
    long started = System.nanoTime(), cpuStarted = cpu(), count = 0, tokenCount = 0, empty = 0;
    if (Files.exists(index)) try (var files = Files.list(index)) {
      if (files.findAny().isPresent()) throw new IllegalArgumentException("Index output exists; choose a new directory or query phase");
    }
    Files.createDirectories(index);
    // Explicit field TokenStreams bypass this otherwise unused analyzer.
    try (Directory directory = FSDirectory.open(index);
         IndexWriter writer = new IndexWriter(directory, new IndexWriterConfig(new WhitespaceAnalyzer())
           .setOpenMode(IndexWriterConfig.OpenMode.CREATE).setRAMBufferSizeMB(ramBuffer)
           .setSimilarity(new BM25Similarity(1.2f, .75f)));
         BufferedReader source = Files.newBufferedReader(corpus, StandardCharsets.UTF_8)) {
      String line;
      while ((line = source.readLine()) != null) {
        String[] fields = line.split("\\t", -1);
        String id = decode(fields[0]), title = decode(fields[1]), body = decode(fields[2]);
        String merged = title.isEmpty() ? body : body.isEmpty() ? title : title + SEPARATOR + body;
        String[] values = tokens(merged);
        Document document = new Document();
        document.add(new StoredField("id", id));
        document.add(new SortedDocValuesField("id", new BytesRef(id)));
        document.add(new Field("text", new SavedTokens(values), TextField.TYPE_NOT_STORED));
        writer.addDocument(document); count++; tokenCount += values.length;
        if (values.length == 0) empty++;
        if (count % 100000 == 0) System.out.println(json(object("phase", "lucene-build", "documents", count)));
      }
      writer.forceMerge(1); writer.commit();
    }
    return object("documents", count, "tokens", tokenCount, "zeroTokenDocuments", empty,
      "bytes", bytes(index), "buildMs", millis(started), "buildCpuMs", (cpu() - cpuStarted) / 1e6,
      "ramBufferMiB", ramBuffer, "durability", "forceMerge(1), normal Lucene commit, and writer close included",
      "input", "Prepared TSV reading and Base64 decoding included; shared analyzer and transport preparation excluded",
      "memory", memory());
  }
  static List<Request> requests(Path path) throws IOException {
    List<Request> result = new ArrayList<>(); int maximum = 0;
    try (BufferedReader input = Files.newBufferedReader(path, StandardCharsets.UTF_8)) {
      String line;
      while ((line = input.readLine()) != null) {
        String[] fields = line.split("\\t", -1); String[] terms = tokens(decode(fields[1]));
        maximum = Math.max(maximum, terms.length); result.add(new Request(decode(fields[0]), terms));
      }
    }
    IndexSearcher.setMaxClauseCount(Math.max(1024, maximum)); return result;
  }
  static Query query(Request request) {
    LinkedHashSet<String> unique = new LinkedHashSet<>(List.of(request.terms));
    if (unique.isEmpty()) return new MatchNoDocsQuery();
    BooleanQuery.Builder result = new BooleanQuery.Builder();
    for (String term : unique) result.add(new TermQuery(new Term("text", term)), BooleanClause.Occur.SHOULD);
    result.setMinimumNumberShouldMatch(1); return result.build();
  }
  static final class Session implements AutoCloseable {
    final Directory directory;
    final DirectoryReader reader;
    final IndexSearcher searcher;
    final double openMs, openCpuMs;
    Session(Path index) throws Exception {
      long started = System.nanoTime(), cpuStarted = cpu();
      directory = FSDirectory.open(index); reader = DirectoryReader.open(directory);
      searcher = new IndexSearcher(reader);
      searcher.setSimilarity(new BM25Similarity(1.2f, .75f)); searcher.setQueryCache(null);
      openMs = millis(started); openCpuMs = (cpu() - cpuStarted) / 1e6;
    }
    public void close() throws Exception { reader.close(); directory.close(); }
  }
  static Map<String,Object> queries(Path queryFile, Path index, int repetitions, int limit, String schedule) throws Exception {
    List<Map<String,Object>> samples = new ArrayList<>();
    List<Request> requests = requests(queryFile);
    long started = System.nanoTime(), cpuStarted = cpu();
    Map<String,Object> statistics = null;
    List<String> modes = schedule.equals("both") ? List.of("shared-reader", "fresh-repeat") : List.of(schedule);
    for (String mode : modes) {
      Session shared = mode.equals("shared-reader") ? new Session(index) : null;
      Map<String,Object> sharedFirst = null; int completed = 0;
      try {
        for (Request request : requests) {
          Session current = shared == null ? new Session(index) : shared;
          Map<String,Object> first = null;
          try {
            for (int repetition = 0; repetition < (shared == null ? repetitions : 1); repetition++) {
              long queryStart = System.nanoTime(), queryCpu = cpu();
              TopFieldDocs hits = current.searcher.search(query(request), limit, ORDER, true);
              List<String> ids = new ArrayList<>(); List<Float> scores = new ArrayList<>();
              StoredFields stored = current.searcher.storedFields();
              for (ScoreDoc hit : hits.scoreDocs) { ids.add(stored.document(hit.doc).get("id")); scores.add(hit.score); }
              double elapsed = millis(queryStart), usedCpu = (cpu() - queryCpu) / 1e6;
              boolean opening = repetition == 0 && (shared == null || completed == 0);
              Map<String,Object> sample = object("query", request.id,
                "state", shared != null ? "shared-reader" : repetition == 0 ? "fresh-reader" : "warm-repeat",
                "repetition", repetition, "elapsedMs", elapsed, "cpuMs", usedCpu,
                "openMs", opening ? current.openMs : 0, "openCpuMs", opening ? current.openCpuMs : 0,
                "ids", ids, "scores", scores, "reportedTotalHits", hits.totalHits.value,
                "totalHitsRelation", hits.totalHits.relation.toString());
              samples.add(sample); if (repetition == 0) first = sample;
              if (shared != null && sharedFirst == null) sharedFirst = sample;
            }
            if (statistics == null) {
              Terms terms = MultiTerms.getTerms(current.reader, "text");
              statistics = object("documents", current.reader.numDocs(),
                "fieldDocuments", terms == null ? 0 : terms.getDocCount(),
                "vocabulary", terms == null ? 0 : terms.size(), "tokens", terms == null ? 0 : terms.getSumTotalTermFreq());
            }
          } finally {
            if (shared == null) {
              long closeStart = System.nanoTime(); current.close();
              if (first != null) first.put("closeMs", millis(closeStart));
            }
          }
          if (++completed % 50 == 0)
            System.out.println(json(object("phase", "lucene-query", "state", mode, "queries", completed)));
        }
      } finally {
        if (shared != null) {
          long closeStart = System.nanoTime(); shared.close();
          if (sharedFirst != null) sharedFirst.put("closeMs", millis(closeStart));
        }
      }
    }
    return object("samples", samples, "statistics", statistics, "bytes", bytes(index),
      "queryRunMs", millis(started), "queryRunCpuMs", (cpu() - cpuStarted) / 1e6, "memory", memory());
  }
  /** Small-fixture audit only: actual indexed terms, document IDs, and positions. */
  static Map<String,Object> inspect(Path index) throws Exception {
    List<Map<String,Object>> instances = new ArrayList<>();
    try (Directory directory = FSDirectory.open(index); DirectoryReader reader = DirectoryReader.open(directory)) {
      Terms terms = MultiTerms.getTerms(reader, "text");
      if (terms != null) {
        TermsEnum iterator = terms.iterator(); BytesRef term;
        while ((term = iterator.next()) != null) {
          PostingsEnum postings = iterator.postings(null, PostingsEnum.POSITIONS); int doc;
          while ((doc = postings.nextDoc()) != PostingsEnum.NO_MORE_DOCS) {
            List<Integer> positions = new ArrayList<>();
            for (int i = 0, n = postings.freq(); i < n; i++) positions.add(postings.nextPosition());
            instances.add(object("term", term.utf8ToString(), "id", reader.storedFields().document(doc).get("id"), "positions", positions));
          }
        }
      }
    }
    return object("instances", instances);
  }
  public static void main(String[] args) throws Exception {
    String phase = args[0];
    Path corpus = Path.of(args[1]), queryFile = Path.of(args[2]), index = Path.of(args[3]), output = Path.of(args[4]);
    int repetitions = Integer.parseInt(args[5]), limit = Integer.parseInt(args[6]);
    double ramBuffer = Double.parseDouble(args[7]);
    Map<String,Object> result = object("engine", "Lucene", "lucene", "9.12.0", "java", System.getProperty("java.version"), "phase", phase);
    if (phase.equals("build") || phase.equals("all")) result.put("build", build(corpus, index, ramBuffer));
    if (phase.equals("query") || phase.equals("all")) result.putAll(queries(queryFile, index, repetitions, limit, args[8]));
    if (phase.equals("inspect")) result.putAll(inspect(index));
    Files.writeString(output, json(result) + "\n", StandardCharsets.UTF_8);
    System.out.println(json(object("phase", phase, "complete", true)));
  }
}
