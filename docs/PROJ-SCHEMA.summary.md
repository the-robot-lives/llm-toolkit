# Project Schema — Summary

<!-- 〚📁:𓹋𓊻𓺗𓃔〛 Project Schema Summary :: Condensed schema reference: storage.ts boot DDL and database.md column detail. -->

Persistence: single SQLite file `~/.llm-toolkit/llm-toolkit.db` (WAL, FKs ON,
sqlite-vec optional). Schema source: `packages/api/src/services/storage.ts`
(idempotent boot DDL + PRAGMA column-add migrations — no Liquibase/Postgres).
Column detail + measured size profile: docs/schema/database.md.

```mermaid
erDiagram
    conversations ||--o{ messages : "flattened (FTS'd)"
    conversations ||--o{ universal_messages : "structured"
    conversations ||--o{ raw_transcript_events : "raw audit"
    conversations ||--o{ conversation_work_items : "LLM work units"
    conversations ||--o{ thread_edits : "edits"
    conversations ||--o{ dataset_entries : "source"
    datasets ||--o{ dataset_entries : "contains"
```

| Table | PK | Cols | Notes |
|-------|----|------|-------|
| conversations | TEXT id | 18 | harness, project_path, slug (uniq), tags JSON, status, source_path; enrichment tier (`full`/`listing`) + source_mtime/size drive two-tier indexing; content_hash + indexed_at skip unchanged re-parse |
| messages | INTEGER id | 5 | lossy FTS rows; FK conversation_id |
| universal_messages | TEXT id | 5 | structured JSON payload; cross-harness transfer |
| raw_transcript_events | TEXT id | 6 | provider-native audit/replay; largest table (~6.5 GB / 1.44M rows); retention under review |
| conversation_work_items | TEXT id | 10 | kind, evidence, range, confidence |
| thread_edits | TEXT id | 7 | non-destructive edit versions (messages JSON, status) |
| datasets | TEXT name | 6 | fine-tune collections (version, entry_count) |
| dataset_entries | TEXT id | 10 | quality gold/silver/bronze, message range |
| saved_prompts | TEXT id | 10 | tags/evals JSON, conversation provenance |
| project_metadata | TEXT project_path | 5 | title/description/tags |
| tag_metadata | TEXT name | 4 | color (default #06B6D4), description |
| settings | TEXT key | 3 | `app_config` JSON = LLM profiles + indexing defaults (holds keys) |

Virtual: `messages_fts` (FTS5, trigger-synced), `conversation_vectors` +
`work_item_vectors` (vec0, float[384], only if sqlite-vec loads; 0 rows at
2026-12-17 measure).

Indexer phases: idle → listing → scan → describe → work-items → embed → done.
Listing pass upserts stub rows (`enrichment='listing'`, mtime/size-skip) ahead of
full parse; scan sets `enrichment='full'` + content_hash + indexed_at.
Live profile (2026-12-17): raw_transcript_events 1.44M rows/~6.5 GB,
universal_messages 459k/~4.1 GB, messages 459k/~0.8 GB, messages_fts ~356 MB,
conversations 3,650 (2,136 full / 1,514 listing); DB file ~12 GB.

Config artifacts: `~/.config/skill-manage/{config,catalog}.yaml` (templates in
`skill-manage/schema/`); MCP server registration rewrites `~/.claude.json`,
`*.mcp.json`, `settings.json`, TOML variants; NPL plugin config
`.npl/npl-plugin.config.yaml` (project) / `~/.config/npl/...` (user) — services[]
stdio/http defs + mcp_sync.targets, lifecycle via service-supervisor; env:
`LLM_TOOLKIT_DATA_DIR`, `LLM_TOOLKIT_WATCH_PATHS`, `LLM_TOOLKIT_WATCH`, `PORT`,
`SKILL_REPO`, `CLAUDE_MEMORY_ROOT`, `NPL_CONFIG_HOME`.
Non-SQLite stores: Claude Code project-memory dirs (`/api/memory`, Rust
`crates/claude-memory` napi; format + contract in docs/claude-memory-contract.md)
and runtime-dir OAuth token files (`~/.llm-toolkit/*-oauth.json`).
Timestamps: TEXT ISO-8601 (`created_at`/`updated_at`).
Data interfaces: Hono REST API on :3100 (`packages/api/src/routes/`) — JSON
request/response over the tables above (conversations ~33, datasets ~15, index 3,
artifacts, search via FTS+vec0 KNN, projects/tags/prompts, llm/config) plus
`memory` (filesystem CRUD) and `services` (plugin config + supervisor). No queues,
sockets, or KV store. Tree map of schema sources: docs/PROJ-LAYOUT.md.
