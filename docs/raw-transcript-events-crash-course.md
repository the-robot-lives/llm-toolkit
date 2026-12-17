# Crash Course: `raw_transcript_events`

*As of 2026-12-17. Written for the owner to decide what to do with this table. Nothing here has been executed — the table is untouched. Verified live against `~/.llm-toolkit/llm-toolkit.db` read-only and against the code on `develop`.*

---

## 1. What it is, in one paragraph

`raw_transcript_events` is a **verbatim cache of every event record the indexer saw while parsing each harness's on-disk transcripts** — each JSONL line from Claude/Codex, each Grok record (minus `encrypted_content`), each Antigravity protobuf step reduced to a small summary object. It stores one row per *source event*, which is a much finer grain than the message layers: a conversation with 78 searchable messages can have 100,564 raw events (tool calls, attachments, API request blobs, queue ops). It is **not** the search index, **not** what the thread view reads, and **not** what continuation/transfer uses — except for grok/agy, where it *is* the portability reader's fallback (see §4). Every byte in it is re-derivable from the on-disk sources; it is a cache, not an archive.

## 2. Schema

```sql
CREATE TABLE raw_transcript_events (
  id              TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL,
  timestamp       TEXT NOT NULL,
  harness         TEXT NOT NULL,
  event_type      TEXT NOT NULL,
  payload         TEXT NOT NULL,          -- JSON.stringify of the source event
  FOREIGN KEY(conversation_id) REFERENCES conversations(id)
);
CREATE INDEX idx_raw_events_conversation ON raw_transcript_events(conversation_id);
```

That's all of it: table + PK autoindex + one conversation_id index (~40 MB). **No triggers, no FTS on this table** — the `messages_ai/ad/au` FTS triggers belong to `messages`. IDs are path-index-based for claude/codex (regenerated on every re-index) and content-hash/step-id based for grok/agy.

## 3. How it's written (one path only)

```
watcher / indexAll
  → indexer.ts:699  indexParsedFile()
      → storage.ts:687  DELETE FROM raw_transcript_events WHERE conversation_id = ?
      → storage.ts:690  transactional bulk re-INSERT, payload = JSON.stringify(event.raw)
```

- `indexParsedFile` writes **all three layers back-to-back** per file: `messages` (storage.ts:644 delete), `universal_messages` (659), `raw_transcript_events` (687). A content-hash short-circuit (indexer.ts:670/673/695) skips all three when the file's hash is unchanged.
- The delete-all-then-reinsert pattern is why any changed conversation re-writes its full raw history — a meaningful share of the write amplification (a 100k-row conversation reinserts all 100k rows when one line is appended).

## 4. How it's read (the whole list)

One SELECT in the codebase: `getRawTranscriptEvents` (storage.ts:703). Its consumers:

| Consumer | Path | Impact if the table were empty |
|---|---|---|
| `GET /conversations/:id/universal?raw=true` | conversations.ts:148-172 (raw fetched **only** with `?raw=true`) | raw JSON view returns empty |
| **Portability `load()` — grok/agy only** | conversation-portability.ts:86; claude/codex/gemini re-parse the source file from disk instead (:76-84) | **clone/transfer/format for grok + agy breaks** until re-indexed |
| CLI Continue Session page | ContinueSessionPage.tsx:61 (raw JSON), :107 ("N raw events") | cosmetic only |
| CLI + Web sessionWorkflow | fetch `?raw=true`, but `buildContinuationPayload` uses only `messages` | none |

**Not affected by this table at all:** FTS search (built from `messages`, storage.ts:181-200), thread view (`messages` / source file), stats, memory extraction (`universal_messages`), continuation payload (`universal_messages`).

## 5. The three-layer relationship

| Layer | Rows | Size | Grain | Used for |
|---|---|---|---|---|
| `raw_transcript_events` | 1,444,224 | ~6.5 GiB on disk (5.98 GB payload) | 1 row per **source event** | raw replay/portability (grok/agy), UI debug view |
| `universal_messages` | 459,367 | ~4.1 GB payload | normalized cross-harness message JSON | continuation, transfer, memory extraction |
| `messages` | 459,429 | ~0.74 GB content | flat role+text | **FTS search**, thread view |

Duplication is real: `universal_messages.payload` for grok embeds the source record verbatim as `providerRaw` (grok.ts:164) while the same records also sit in the raw layer; the ~1,284:1 raw-to-message fan-out on big claude conversations is all the tool/attachment/API-blob events that never become messages.

## 6. Size facts (live, 2026-12-17)

- DB file: 12 GB + 495 MB WAL; this table = **6,517.9 MiB (≈54% of the DB)**, index +39.5 MiB.
- Payload: avg 4.1 KB, p95 10 KB, max 26.9 MB (single event).
- By harness: claude 1.43M rows / 5.97 GB (**99%**); codex 8.9k / 10.3 MB; agy 5.2k / 283 KB; grok 168 / 760 KB.
- By event_type bytes: user 1.45 GB, attachment 1.37 GB, api-request-blob 1.35 GB, assistant 1.07 GB, then a tail of api-request/shape, data-flow, system, queue-op. Message text ≈ 42%; tool/context blobs ≈ 53%.
- 2,135 of 3,650 conversations have raw rows; avg 676 rows, max 100,564.

## 7. Re-derivability verdict: pure cache

| Harness | Can rebuild? | Notes |
|---|---|---|
| claude | ✅ verbatim from `~/.claude/projects/**/*.jsonl` | payload is a re-stringify of the source record |
| codex | ✅ from `~/.codex/sessions` | caveat already in code: for paginated-history sessions the rollout file is "an indexing view only" — DB mirrors the file, and the file itself may be narrower than Codex's own history |
| grok | ✅ from `chat_history.jsonl` | DB rows deliberately **lack** `encrypted_content` the source keeps — DB ⊂ source, by design |
| agy | ✅ deterministically | payload here is a *computed lossy summary* `{idx,stepType,status,byteLength}`; the protobuf blobs live only in Antigravity's own DBs and were never stored here |

Caveats: rows whose source files were **deleted since indexing** are unrecoverable copies; that's the only class of data loss a drop would cause.

## 8. The decision in front of you

- **Drop + rebuild-on-demand** (or simply stop writing the layer): reclaims ~6.4 GiB (file shrink needs `VACUUM`), removes the biggest write-amplification term, costs grok/agy portability until re-index, and needs a code change in `indexParsedFile` + the portability fallback.
- **Keep, but stop the full-delete-reinsert**: per-conversation incremental raw writes fix most of the CPU cost while keeping everything.
- **Keep as-is**: zero risk, keeps the claude raw replay view complete even for since-deleted sources.

Middle option worth noting: cap the raw layer by `event_type` — the tool/blob events are 53% of bytes and nothing reads them except the CLI debug view.

*Table left untouched per owner instruction. Related: docs/PROJ-SCHEMA.md (being refreshed in parallel).*
