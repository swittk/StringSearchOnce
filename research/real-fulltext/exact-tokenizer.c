/* Research adapter for already analyzed tokens, separated by ASCII Unit Separator.
 * No case conversion, punctuation splitting, Unicode tables, or token truncation.
 * FTS5 extension API: https://www.sqlite.org/fts5.html#custom_tokenizers
 */
#include "sqlite3ext.h"
SQLITE_EXTENSION_INIT1

static int createTokenizer(void *context, const char **args, int count, Fts5Tokenizer **out) {
  (void)context; (void)args;
  if (count) return SQLITE_ERROR;
  *out = (Fts5Tokenizer *)sqlite3_malloc(1);
  return *out ? SQLITE_OK : SQLITE_NOMEM;
}
static void deleteTokenizer(Fts5Tokenizer *tokenizer) { sqlite3_free(tokenizer); }
static int tokenize(Fts5Tokenizer *tokenizer, void *context, int flags,
                    const char *text, int length,
                    int (*emit)(void *, int, const char *, int, int, int)) {
  (void)tokenizer; (void)flags;
  int start = 0;
  for (int end = 0; end <= length; end++) {
    if (end == length || text[end] == 0x1f) {
      if (end > start) {
        /* FTS5 otherwise silently truncates larger valid tokens. */
        if (end - start > 32768) return SQLITE_TOOBIG;
        int result = emit(context, 0, text + start, end - start, start, end);
        if (result != SQLITE_OK) return result;
      }
      start = end + 1;
    }
  }
  return SQLITE_OK;
}
#ifdef _WIN32
__declspec(dllexport)
#endif
int sqlite3_exacttokens_init(sqlite3 *database, char **error, const sqlite3_api_routines *routines) {
  SQLITE_EXTENSION_INIT2(routines);
  sqlite3_stmt *statement = 0;
  fts5_api *api = 0;
  int result = sqlite3_prepare_v2(database, "SELECT fts5(?1)", -1, &statement, 0);
  if (result == SQLITE_OK) {
    result = sqlite3_bind_pointer(statement, 1, &api, "fts5_api_ptr", 0);
    if (result == SQLITE_OK && sqlite3_step(statement) != SQLITE_ROW) result = sqlite3_errcode(database);
  }
  sqlite3_finalize(statement);
  if (result != SQLITE_OK) return result;
  if (!api) {
    *error = sqlite3_mprintf("FTS5 tokenizer API unavailable");
    return SQLITE_ERROR;
  }
  fts5_tokenizer methods = { createTokenizer, deleteTokenizer, tokenize };
  return api->xCreateTokenizer(api, "saved_tokens", 0, &methods, 0);
}
