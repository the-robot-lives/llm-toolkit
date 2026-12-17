# Schema — SQLite database detail

<!-- 〚📁:𓶸𓣛𔙃𓌘〛 SQLite Database Schema Reference :: Column-level reference for the llm-toolkit SQLite database. -->

Column-level reference for `~/.llm-toolkit/llm-toolkit.db`. Source of truth:
[`packages/api/src/services/storage.ts`](../../packages/api/src/services/storage.ts)
(idempotent boot DDL + `PRAGMA table_info` column-add migrations). ERDs, table
inventory, and non-SQLite artifacts: [`docs/PROJ-SCHEMA.md`](../PROJ-SCHEMA.md).

Size figures below were measured read-only (`dbstat`, `count(*)`) against the live
DB on **2026-12-17**; row counts grow continuously while indexing runs.

## Size profile

| Table | Rows | On-disk | Notes |
|-------|-----:|--------:|-------|
| raw_transcript_events | 1,444,224 | ~6.5 GB | Largest table; retention under review (see below) |
| universal_messages | 459,367 | ~4.1 GB | JSON payload per structured message |
| messages | 459,429 | ~0.8 GB | Flattened lossy layer (FTS source) |
| messages_fts (data+docsize+idx) | — | ~356 MB | FTS5 shadow tables |
| conversations | 3,650 | ~1.7 MB | 2,136 `enrichment=full` / 1,514 `enrichment=listing` |
| conversation_work_items | 920 | ~0.6 MB | LLM-extracted work units |
| settings | 2 | <0.1 MB | `app_config`, `memory-extraction:<hash>` |
| thread_edits, datasets, dataset_entries, saved_prompts, project_metadata, tag_metadata | 0 | <0.1 MB | Defined, not yet populated on this install |
| conversation_vectors / work_item_vectors | 0 | — | sqlite-vec loads; embeddings not yet populated |

DB file total ~12 GB on disk (+~495 MB WAL at measure time). Harness mix:
claude 3,557 · agy 66 · codex 23 · grok 4.

## Core content

### conversations

One row per harness session. 18 columns — boot DDL now creates
`enrichment`/`source_mtime`/`source_size` directly; `content_hash`/`indexed_at`
are added by `migrateIndexingColumns` on every boot that lacks them.

| Column | Type | Nullable | Default | Description |
|--------|------|----------|---------|-------------|
| id | TEXT | No | — | PK (harness-assigned / generated / `listingStubId` for stubs) |
| harness | TEXT | No | `'claude'` | `claude \| codex \| gemini \| grok \| agy \| opencode \| aider \| other` |
| project_path | TEXT | No | — | Project/source directory |
| started_at / updated_at | TEXT | No | — | ISO-8601 timestamps |
| message_count | INTEGER | No | 0 | Denormalized count (0 on listing stubs) |
| title | TEXT | No | `''` | Display title (listing stubs: head-sample/summary title) |
| slug | TEXT | Yes | NULL | UNIQUE URL slug |
| description / summary | TEXT | Yes | NULL | LLM/user metadata (agy listing sets summary preview) |
| tags | TEXT | No | `'[]'` | JSON array of tags |
| status | TEXT | No | `'active'` | Lifecycle status |
| source_path | TEXT | No | — | Original transcript path (JSONL / chat_history.jsonl / agy .db) |
| content_hash | TEXT | Yes | NULL | Source-file hash; unchanged files skip re-parse/re-enrich |
| indexed_at | INTEGER | Yes | NULL | Epoch-ms of last full enrichment pass |
| enrichment | TEXT | No | `'full'` | Tier: `'listing'` = stub row (no bodies parsed); `'full'` = parsed + enriched |
| source_mtime | INTEGER | Yes | NULL | Source-file mtime (epoch-ms) — listing-pass skip key |
| source_size | INTEGER | Yes | NULL | Source-file size (bytes) — listing-pass skip key |

**Indexes**: `idx_conversations_project (project_path)`, `idx_conversations_updated (updated_at)`,
`idx_conversations_harness (harness)`, `idx_conversations_slug (slug)` (unique — see Quirks)

### messages

Flattened role/content rows optimized for FTS + list views (lossy by design).

| Column | Type | Nullable | Description |
|--------|------|----------|-------------|
| id | INTEGER | No | PK AUTOINCREMENT; rowid for FTS |
| conversation_id | TEXT | No | FK → conversations |
| role / content / timestamp | TEXT | No | Flattened body |

**Indexes**: `idx_messages_conversation (conversation_id)`

### universal_messages

Structured cross-harness messages (JSON `payload`) for transfer, memory hooks,
continuation. Same shape family as `messages` but lossless.

| Column | Type | Nullable | Description |
|--------|------|----------|-------------|
| id | TEXT | No | PK |
| conversation_id | TEXT | No | FK → conversations |
| role / timestamp / payload | TEXT | No | Structured message |

**Indexes**: `idx_universal_messages_conversation (conversation_id)`

### raw_transcript_events

Provider-native records kept verbatim for audit / replay / re-parse. Written by
the scan phase alongside `universal_messages` — the two layers cover the same
source events, one verbatim, one normalized.

> **Retention under review.** At ~1.44M rows / ~6.5 GB this is the largest table
> (~half the DB file). Whether/how much verbatim history to keep is an open
> decision (pending) — no retention or removal policy is implemented yet. Do not
> treat either layer as droppable until that decision lands.

| Column | Type | Nullable | Description |
|--------|------|----------|-------------|
| id | TEXT | No | PK |
| conversation_id | TEXT | No | FK → conversations |
| timestamp / harness / event_type / payload | TEXT | No | Verbatim provider event |

**Indexes**: `idx_raw_events_conversation (conversation_id)`

### conversation_work_items

Optional LLM-extracted work units.

| Column | Type | Nullable | Default | Description |
|--------|------|----------|---------|-------------|
| id | TEXT | No | — | PK |
| conversation_id | TEXT | No | — | FK → conversations |
| kind / title / description | TEXT | No | — | Work-unit fields |
| evidence | TEXT | Yes | NULL | Supporting excerpt |
| start_index / end_index | INTEGER | No | 0 | Message range |
| confidence | REAL | No | 0 | 0–1 |
| created_at | TEXT | No | — | |

**Indexes**: `idx_work_items_conversation (conversation_id)`

## Curation

### thread_edits

Non-destructive edit versions: `id` PK, `source_id` FK → conversations,
`description` (`''`), `status` (`'finalized'`), `messages` JSON (`'[]'`),
`created_at`, `updated_at` (`''`). Index: `idx_edits_source (source_id)`.

### datasets / dataset_entries

Named fine-tune collections. `datasets`: `name` PK, `description`, `version` (1),
`created_at`, `updated_at`, `entry_count` (0). `dataset_entries`: `id` PK,
`dataset_name` FK, `conversation_id` FK, `edit_id` (nullable thread_edits ref),
`start_index`/`end_index`, `quality` (`'silver'`; gold/silver/bronze),
`system_prompt` (nullable), `messages` JSON, `created_at`.
Index: `idx_entries_dataset (dataset_name)`.

### saved_prompts

Extracted prompts: `id` PK, `title`, `content`, `role` (`'user'`), `tags` JSON,
`evals` (nullable JSON), optional provenance `source_conversation_id` /
`source_message_index`, `created_at`, `updated_at`.

### project_metadata / tag_metadata / settings

- `project_metadata` — `project_path` PK, nullable `title`/`description`, `tags` JSON, `updated_at`.
- `tag_metadata` — `name` PK, `color` (`'#06B6D4'`), `description` (`''`), `created_at`.
- `settings` — `key` PK, `value`, `updated_at`. Keys today: `app_config` (LLM
  profiles + indexing defaults; holds provider API keys), `memory-extraction:<hash>`.

## Virtual tables

- `messages_fts` — FTS5, external content on `messages(rowid, content)`;
  sync triggers `messages_ai` / `messages_ad` / `messages_au`.
- `conversation_vectors`, `work_item_vectors` — vec0, `id TEXT PK`,
  `embedding float[384]`; created only when the sqlite-vec extension loads
  (graceful skip otherwise, `vecAvailable = false`).

## Quirks (DDL vs live DB)

- `idx_conversations_slug` exists only on DBs upgraded via `migrateConversationsMeta`.
  On DBs created from the current boot DDL the `slug TEXT UNIQUE` inline constraint
  enforces uniqueness through `sqlite_autoindex_conversations_2` — no functional
  difference, just a missing named index on fresh installs.
- Column order differs between fresh-DDL and migrated DBs (`ALTER TABLE ADD COLUMN`
  appends). Cosmetic only; column sets match the DDL + migrations exactly.
