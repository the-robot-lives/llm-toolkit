# Data Flow

<!-- 〚📁:𓫭𓡶𔑎𔋄〛 Data Flow Architecture :: Indexing pipeline and query flow diagrams. -->

## Indexing pipeline

```mermaid
flowchart LR
    A["Harness transcript files"] -->|listing probe| L["Listing-tier stubs<br/>(enrichment = listing)"]
    A -->|glob scan| B[IndexerService]
    B -->|parse by harness| C[Raw transcript events]
    C -->|normalize| U[UniversalMessage records]
    U -->|flatten| M[Search messages]
    C -->|retain| D[(SQLite)]
    U -->|upsert| D
    M -->|upsert| D
    M -->|embed text| E[EmbeddingService]
    E -->|384-dim vectors| D
    M -->|optional LLM| W[conversation_work_items]
    W --> D
```

`indexAll` runs phases strictly in order: **listing → scan → describe → work-items → embed → done** (a 2.5 s `done` hold lets pollers observe completion, then back to `idle`).

1. **Listing pass** — cheap per-source walks that upsert listing-tier conversation stubs (`enrichment = 'listing'`, synthetic id `listing:<sha256[:16]>`). Only mtimes, small head/tail file samples, and summary text are read — never full message bodies. Antigravity's listing tier reads only `conversation_summaries.db` and never parses conversation payloads. The UI is usable at this tier; the stub is deleted once the full parse establishes the real conversation id.
2. **Discovery/scan** — the scan phase globs configured harness sources (defaults: Claude `~/.claude/projects`, Codex `~/.codex/sessions`, Grok `~/.grok/sessions`, Antigravity `~/.gemini/antigravity-cli`), skips files whose mtime/hash is unchanged, and fully parses the rest.
3. **Raw retention** — source records stored as provider-specific `raw_transcript_events`.
4. **Normalization** — supported importers convert into `UniversalMessage` blocks (transfer / memory / continuation).
5. **Search flattening** — universal content flattened to text `messages` for FTS + semantic search.
6. **Embedding** — message text embedded via `all-MiniLM-L6-v2` into sqlite-vec when available. Describe/embed phases **self-gate** on LLM/embedding readiness; startup never holds the initial index hostage to model warmup (`packages/api/src/index.ts` kicks `indexAll()` immediately and warms models in parallel).
7. **Work extraction** (optional) — when LlmService is configured, batches of messages may yield `conversation_work_items`.
8. **Watching** — chokidar watches per-harness globs (`**/*.jsonl`; Grok `**/chat_history.jsonl`; Antigravity `conversations/*.db`) with `awaitWriteFinish` and a 2 s per-file debounce; each event schedules a full `indexFile` re-parse.

Gemini has an implemented importer (`services/native/gemini.ts`) but is **not** in the default source registration; OpenCode, Aider, and Other source ids are accepted but remain pending.

## Progress, status, and readiness

All progress writes flow through one `setProgress()` that preserves `startedAtMs` across a run, stamps `phaseStartedAtMs` on phase changes, EWMA-updates `ratePerSec` within a phase, and snapshots per-phase `durations` at run completion. Phases: `idle | listing | scan | describe | work-items | embed | done`.

- **`GET /api/index/status`** returns the status plus additive fields: `capabilities` (`ftsReady` = indexed and idle, `semanticReady` = embedding model ready **and** sqlite-vec loaded, `listingReady` = any conversation row), `tiers` (`listing` / `full` counts via `GROUP BY enrichment`), `durations`, and the extended progress object.
- **`GET /api/dev/health`** self-reports from in-memory state: process (pid, uptime, RSS, event-loop lag from a boot-started unref'd 500 ms drift sampler), llm, embeddings, storage, indexer progress, and supervisor services.

## Client behavior during indexing

- **Web** shares one adaptive poller (`IndexStatusContext`): 1.5 s while a warm-eligible phase is running, 15 s once idle/errored; missing progress while `indexing` is treated conservatively as active.
- **ReadinessGate** dims and disables pending features, showing a blocking label with an ETA pill computed by `lib/eta.ts` from `phaseStartedAtMs` / `current` / `total`.
- **Explore** keeps FTS gated while a front-of-pipeline phase (`listing` / `scan`) is running; listing-tier rows are badged.
- **Thread** polls `/messages` every 5 s only while `meta.enrichment === "listing"` and stops once the full parse lands.

## Known operational costs

Stated factually; no fix shipped:

- Watcher bursts cause **synchronous re-parse storms**: every `add`/`change` event schedules a full `indexFile` re-parse (2 s per-file debounce only; no coalescing or queue across distinct files).
- The local embedding model (`all-MiniLM-L6-v2` via transformers.js) takes **~17 s to load** on first boot; until then semantic search stays gated.
- `raw_transcript_events` accumulates provider-native records for every session with **no retention or pruning policy** — growth is under review.

Skill enable/disable does **not** go through this pipeline — it only writes filesystem symlinks. → [skills.md](skills.md)

## Search pipeline

```mermaid
flowchart LR
    Q[Query string] --> FTS[FTS5 full-text / BM25]
    Q --> SEM[Embed query → cosine / KNN]
    FTS --> R[Ranked results]
    SEM --> R
```

- **FTS mode** — SQLite FTS5 with BM25 ranking over message content
- **Semantic mode** — Query embedded; similarity against stored vectors via sqlite-vec

## Client data flow

Web and CLI talk to the API via HTTP `fetch` to `localhost:3100/api/*`. Shared `ensureApi()` auto-starts the API if it is not already healthy. CORS allows the Vite origin `http://localhost:5173`.

`llm-toolkit recent` is a special path: it reads the SQLite DB directly (no API required) for fast recent-session listing.

## Harness transform / session continue

```text
Universal messages
    → harness-transform (Claude / Codex export payloads when supported)
    → session-workflow continuation payload (continue | transfer)
    → memory hook stubs (planned)
```

Cross-harness **transfer** façade still returns pending/warning results until compatibility tests land; transform exporters for Claude and Codex are implemented for continuation readiness.

## skill-manage (out-of-band)

skill-manage does not use the conversation DB. Flow: config + catalog YAML → discover source trees → classify provider install dirs → symlink enable/disable / audit. Invoked via `llm-toolkit skill` or the release binary.

## Record / entity types

Claude JSONL record types (shared): `permission-mode`, `user`, `assistant`, `attachment`, `system`, `file-history-snapshot`, `last-prompt`, `queue-operation`, `custom-title`, `agent-name`.

Canonical: `RawTranscriptEvent`, `UniversalThread`, `UniversalMessage`, `UniversalContentBlock`.

Derived: `Conversation` (with `enrichment` tier), `SearchResult`, `ThreadEdit`, `Artifact`, `Dataset`, `DatasetEntry`, `SavedPrompt`, `TagMeta`, `ProjectMeta`, `IndexStatus`, `IndexProgress`, `ConversionCandidate`, `AppConfig`, work items.

Supporting: `SearchOptions` (mode fts|semantic), `TokenUsage`, `QualityLabel` (gold|silver|bronze), `ArtifactType` (agent|skill|command|snippet|runbook).
