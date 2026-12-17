# Project Schema

<!-- 〚📁:𔅐𓅉𔑩𓊷〛 llm-toolkit Project Schema :: Data and configuration reference: SQLite persistence, derived index, settings and harness stores. -->

Data & configuration reference for llm-toolkit. **Persistence layer = a single SQLite
database** (not a client/server SQL DB — there is no Liquibase/Postgres; migrations are
code-level `CREATE TABLE IF NOT EXISTS` + `PRAGMA table_info` column-adds in
[`packages/api/src/services/storage.ts`](../packages/api/src/services/storage.ts), the
authoritative source). Column-level detail and the measured size profile live in
[`docs/schema/database.md`](schema/database.md). Config artifacts (YAML configs, JSON MCP
files, env vars), the filesystem Claude-memory store, and the NPL plugin config are
documented below alongside the schema. For where each schema source lives in the tree,
see [`docs/PROJ-LAYOUT.md`](PROJ-LAYOUT.md) (API: `packages/api/src/{routes,services}`,
Rust configs: `skill-manage/schema/`, macOS host: `apps/macos/`).

## Database

- Location: `~/.llm-toolkit/llm-toolkit.db` (override via `LLM_TOOLKIT_DATA_DIR`; legacy `CLAUDE_ASSIST_DATA_DIR`)
- Pragmas: `journal_mode = WAL`, `foreign_keys = ON`
- Extensions: `sqlite-vec` (vec0 virtual tables, 384-dim float32). If the extension fails
  to load, vector tables are skipped and semantic search degrades (`vecAvailable = false`).
- Timestamps: TEXT ISO-8601 strings managed by application code (SQLite has no native
  datetime type); column naming convention is `updated_at`/`created_at`.
- IDs: TEXT (application-generated) except `messages.id` (INTEGER AUTOINCREMENT).

### ERD (Mermaid)

```mermaid
erDiagram
    conversations ||--o{ messages : "flattened rows"
    conversations ||--o{ universal_messages : "structured payload"
    conversations ||--o{ raw_transcript_events : "raw audit"
    conversations ||--o{ conversation_work_items : "extracted work"
    conversations ||--o{ thread_edits : "curation edits"
    conversations ||--o{ dataset_entries : "dataset source"
    conversations ||--o{ saved_prompts : "prompt provenance"
    datasets ||--o{ dataset_entries : "contains"
    messages ||--|| messages_fts : "FTS5 shadow (triggers)"
    conversations ||--o{ conversation_vectors : "vec0 embedding (id)"

    conversations {
        TEXT id PK
        TEXT harness
        TEXT project_path
        TEXT status
        TEXT source_path
        TEXT content_hash
        TEXT enrichment
        INTEGER source_mtime
        INTEGER source_size
        INTEGER indexed_at
    }
    messages {
        INTEGER id PK
        TEXT conversation_id FK
        TEXT role
        TEXT content
    }
    universal_messages {
        TEXT id PK
        TEXT conversation_id FK
        TEXT payload
    }
    raw_transcript_events {
        TEXT id PK
        TEXT conversation_id FK
        TEXT harness
        TEXT event_type
        TEXT payload
    }
    conversation_work_items {
        TEXT id PK
        TEXT conversation_id FK
        TEXT kind
        REAL confidence
    }
    thread_edits {
        TEXT id PK
        TEXT source_id FK
        TEXT status
        TEXT messages
    }
    datasets {
        TEXT name PK
        INTEGER version
        INTEGER entry_count
    }
    dataset_entries {
        TEXT id PK
        TEXT dataset_name FK
        TEXT conversation_id FK
        TEXT quality
    }
    saved_prompts {
        TEXT id PK
        TEXT source_conversation_id FK
        TEXT tags
        TEXT evals
    }
```

### ERD (PlantUML)

```plantuml
@startuml
skinparam linetype ortho

package "Core content" {
  entity conversations {
    * id : TEXT <<PK>>
    * harness : TEXT = 'claude'
    * project_path : TEXT
    slug : TEXT <<unique>>
    * tags : TEXT = '[]'
    * status : TEXT = 'active'
    * source_path : TEXT
    * enrichment : TEXT = 'full'
    source_mtime : INTEGER
    source_size : INTEGER
    content_hash : TEXT
    indexed_at : INTEGER
    --
    * started_at : TEXT
    * updated_at : TEXT
  }
  entity messages {
    * id : INTEGER <<PK>> <<autoincrement>>
    --
    * conversation_id : TEXT <<FK>>
    * role : TEXT
    * content : TEXT
    * timestamp : TEXT
  }
  entity universal_messages {
    * id : TEXT <<PK>>
    --
    * conversation_id : TEXT <<FK>>
    * role : TEXT
    * payload : TEXT
    * timestamp : TEXT
  }
  entity raw_transcript_events {
    * id : TEXT <<PK>>
    --
    * conversation_id : TEXT <<FK>>
    * harness : TEXT
    * event_type : TEXT
    * payload : TEXT
    * timestamp : TEXT
  }
  entity conversation_work_items {
    * id : TEXT <<PK>>
    --
    * conversation_id : TEXT <<FK>>
    * kind : TEXT
    * title : TEXT
    * description : TEXT
    evidence : TEXT
    * start_index : INTEGER = 0
    * end_index : INTEGER = 0
    * confidence : REAL = 0
    * created_at : TEXT
  }
}

package "Curation" {
  entity thread_edits {
    * id : TEXT <<PK>>
    --
    * source_id : TEXT <<FK>>
    * status : TEXT = 'finalized'
    * messages : TEXT = '[]'
    * description : TEXT = ''
    * created_at : TEXT
    * updated_at : TEXT = ''
  }
  entity datasets {
    * name : TEXT <<PK>>
    --
    * description : TEXT = ''
    * version : INTEGER = 1
    * entry_count : INTEGER = 0
    * created_at : TEXT
    * updated_at : TEXT
  }
  entity dataset_entries {
    * id : TEXT <<PK>>
    --
    * dataset_name : TEXT <<FK>>
    * conversation_id : TEXT <<FK>>
    edit_id : TEXT
    * start_index : INTEGER
    * end_index : INTEGER
    * quality : TEXT = 'silver'
    system_prompt : TEXT
    * messages : TEXT = '[]'
    * created_at : TEXT
  }
  entity saved_prompts {
    * id : TEXT <<PK>>
    --
    * title : TEXT
    * content : TEXT
    * role : TEXT = 'user'
    * tags : TEXT = '[]'
    evals : TEXT
    source_conversation_id : TEXT <<FK>>
    source_message_index : INTEGER
    * created_at : TEXT
    * updated_at : TEXT
  }
  entity project_metadata {
    * project_path : TEXT <<PK>>
    --
    title : TEXT
    description : TEXT
    * tags : TEXT = '[]'
    * updated_at : TEXT
  }
  entity tag_metadata {
    * name : TEXT <<PK>>
    --
    * color : TEXT = '#06B6D4'
    * description : TEXT = ''
    * created_at : TEXT
  }
  entity settings {
    * key : TEXT <<PK>>
    --
    * value : TEXT
    * updated_at : TEXT
  }
}

package "Virtual tables (extensions)" {
  entity messages_fts <<FTS5>> {
    content : TEXT
  }
  entity conversation_vectors <<vec0>> {
    * id : TEXT <<PK>>
    embedding : float[384]
  }
  entity work_item_vectors <<vec0>> {
    * id : TEXT <<PK>>
    embedding : float[384]
  }
}

conversations ||--o{ messages
conversations ||--o{ universal_messages
conversations ||--o{ raw_transcript_events
conversations ||--o{ conversation_work_items
conversations ||--o{ thread_edits
conversations ||--o{ dataset_entries
datasets ||--o{ dataset_entries
messages ||--|| messages_fts : "sync triggers"
conversations ||--o{ conversation_vectors : "id-keyed"
@enduml
```

## Tables (inventory)

Column-by-column detail, indexes, and measured size profile:
[`schema/database.md`](schema/database.md).

| Table | Purpose | Live rows (2026-12-17) | On-disk |
|-------|---------|-----------------------:|--------:|
| conversations | One row per harness session; `enrichment` tier (`full`/`listing`), mtime/size skip keys | 3,650 | ~1.7 MB |
| messages | Flattened lossy rows for FTS + list views | 459,429 | ~0.8 GB |
| universal_messages | Structured cross-harness messages (JSON payload) | 459,367 | ~4.1 GB |
| raw_transcript_events | Provider-native verbatim audit/replay layer; retention under review | 1,444,224 | ~6.5 GB |
| conversation_work_items | LLM-extracted work units | 920 | ~0.6 MB |
| thread_edits | Non-destructive edit versions | 0 | — |
| datasets / dataset_entries | Fine-tune collections | 0 | — |
| saved_prompts | Extracted prompts with provenance | 0 | — |
| project_metadata / tag_metadata | User project/tag metadata | 0 | — |
| settings | Key/value config (`app_config`, `memory-extraction:*`) | 2 | <0.1 MB |
| messages_fts | FTS5 over messages.content | — | ~356 MB |
| conversation_vectors / work_item_vectors | vec0 384-dim embeddings | 0 | — |

DB file total ~12 GB (+~495 MB WAL at measure time). Harness mix: claude 3,557 ·
agy 66 · codex 23 · grok 4.

## Indexing pipeline & enrichment tiers

`IndexerService` (`packages/api/src/services/indexer.ts`) runs phases
`idle → listing → scan → describe → work-items → embed → done`:

1. **listing** — cheap per-source walks (claude/codex/grok/agy) that upsert
   listing-tier stub rows (`enrichment='listing'`) so sessions appear immediately.
   No message bodies are parsed — only mtimes, small file head-samples, and
   listing databases; grok lists from `summary.json` + `chat_history.jsonl` stat,
   agy from its `conversation_summaries` db. Files already present with the same
   `(source_path, source_mtime, source_size)` are skipped entirely.
2. **scan** — full parse per file: writes `raw_transcript_events`,
   `universal_messages`, `messages` rows; sets `enrichment='full'`,
   `content_hash`, `indexed_at`.
3. **describe / work-items** — two-tier LLM enrichment passes (title/summary/tags;
   work items), skipped when `content_hash`/`indexed_at` show the source unchanged.
4. **embed** — vec0 embeddings for semantic KNN (vectors currently 0 rows).

`storage.getEnrichmentCounts()` reports per-tier conversation counts
(2,136 full / 1,514 listing at measure time).

**Content hashing**: files are hashed at index time; only new/modified transcripts
re-parse. Per-conversation hashes persist in `conversations.content_hash`, with
enrichment timestamps in `conversations.indexed_at`.

## Migrations

No migration framework. `storage.ts` runs idempotent DDL at every boot, then
column-add migrations via `PRAGMA table_info` checks (order at boot):

1. `migrateThreadEdits` — adds `thread_edits.status`, `thread_edits.updated_at`
2. `migrateConversationsMeta` — adds `conversations.slug` (+ unique index), `description`
3. `migrateConversationHarness` — adds `conversations.harness` (+ index)
4. `migrateIndexingColumns` — adds `conversations.content_hash`, `conversations.indexed_at`
5. `migrateListingColumns` — adds `conversations.enrichment` (default `'full'`),
   `conversations.source_mtime`, `conversations.source_size`
6. `initVectorTable` — loads sqlite-vec, creates vec0 tables (graceful skip on failure)

The current boot DDL creates `slug`, `description`, `harness`, `enrichment`,
`source_mtime`, `source_size` directly; the migrations cover pre-existing DB files.

## Virtual tables

| Table | Type | Purpose | Sync |
|-------|------|---------|------|
| `messages_fts` | FTS5 (external content) | Full-text over `messages.content` | Triggers `messages_ai`/`messages_ad`/`messages_au` |
| `conversation_vectors` | vec0 | 384-dim float32 embeddings for semantic KNN over conversations | Created only if sqlite-vec loads |
| `work_item_vectors` | vec0 | Embeddings over work items | Same |

## Configuration & file-format artifacts

### skill-manage YAML configs (Rust linker)

Templates in [`skill-manage/schema/`](../skill-manage/schema/); installed to `~/.config/skill-manage/`.

| File | Purpose | Top-level keys |
|------|---------|----------------|
| `config.yaml` | Source dirs, provider install targets, defaults | `version`, `sources` (skills/agents/commands → `path` + `priority`), `providers` (claude/codex/grok → `skills_dir`/`agents_dir`/`commands_dir`), `catalog`, `defaults` (`provider: all`, `replace: false`) |
| `catalog.yaml` | Metadata overlay over linked items | `version`, `skills`/`agents`/`commands` (name → `tags`, `work_types`, `providers`, `notes`), `work_types` (name → `description`, `skills`, `agents`, `commands`, `editor_profiles`), `editor_profiles` (name → `description`, `files[]` with `path`+`role`) |

`${SKILL_REPO}` env var is expanded inside source paths.

### MCP config files (read/written by API `mcp-config.ts`)

Format auto-detected by path suffix: `*.mcp.json` (mcp-json), `~/.claude.json`
(claude-json, nested per-project `mcpServers`), `*settings.json` (json-mcpServers),
`.toml` variants (Codex-style). The API reads existing `mcpServers` maps and rewrites
them (JSON or TOML) when registering the llm-toolkit MCP server.

### NPL plugin config (`npl-plugin.config.yaml`, read/written by `services` routes)

Resolution: nearest `.npl/npl-plugin.config.yaml` walking up from CWD
(`findProjectRoot`), else user config under
`$NPL_CONFIG_HOME|$XDG_CONFIG_HOME|~/.config/npl/npl-plugin.config.yaml`.
Loader: [`packages/shared/src/npl-plugin-config.ts`](../packages/shared/src/npl-plugin-config.ts).

| Key | Type | Description |
|-----|------|-------------|
| `version` | number | Config format version (currently `1`) |
| `services[]` | array | Managed services: `name` (required, `^[a-z0-9-]+$`), stdio (`command`, `args[]`, `cwd`, `env`) or `transport: http` (`url` — required for http, `health_url`, `port`), flags `enabled`, `autostart`, `sync_to_stores` |
| `mcp_sync.targets[]` | string[] | Host MCP stores to sync service registrations into |

Lifecycle (start/stop/restart) is driven by `packages/api/src/services/service-supervisor.ts`.

### Claude Code project-memory dirs (filesystem, `/api/memory`)

Not in SQLite: CRUD goes through the Rust `crates/claude-memory` napi module
(`packages/api/native/`). Storage layout, file format (frontmatter + `MEMORY.md`
index per project memory dir), and the normative Rust↔Swift contract are
specified in [`docs/claude-memory-contract.md`](claude-memory-contract.md).

### Runtime data dir (`~/.llm-toolkit/`, env-overridable)

| Path | Content |
|------|---------|
| `llm-toolkit.db` (+ `‑wal`/`‑shm`) | SQLite DB (WAL mode) |
| `memory-oauth.json`, `tobor-oauth.json` | OAuth tokens for memory/tobor integrations (never commit) |

### Environment variables

| Variable | Default | Purpose |
|----------|---------|---------|
| `LLM_TOOLKIT_DATA_DIR` | `~/.llm-toolkit` | Data dir (legacy: `CLAUDE_ASSIST_DATA_DIR`) |
| `LLM_TOOLKIT_WATCH_PATHS` | *(unset → defaults)* | Colon-separated harness source paths |
| `LLM_TOOLKIT_WATCH` | `true` | Enable file watching |
| `PORT` | `3100` | API port |
| `SKILL_REPO` | *(unset)* | skill-manage source path expansion |
| `CLAUDE_MEMORY_ROOT` | `~/.claude/projects` | Memory-route root override (tests) |
| `ANTHROPIC_API_KEY` / `OPENAI_API_KEY` / `ALIBABA_API_KEY` / `DASHSCOPE_API_KEY` | *(unset)* | Per-profile API-key fallbacks when a profile stores no key |
| `OLLAMA_BASE_URL` | *(unset)* | Base URL for `ollama` profiles without an explicit `baseUrl` |
| `NPL_CONFIG_HOME` | *(unset → `XDG_CONFIG_HOME` → `~/.config`)* | Base for user `npl/npl-plugin.config.yaml` |

Default watch sources: `~/.claude/projects` and `~/.codex/sessions` (JSONL).

## Data interfaces (REST API)

Hono API on `:3100` (see `packages/api/src/routes/`, wired in `index-routes.ts`). All
routes are JSON request/response over the SQLite tables above — no queues, sockets, or
KV store. Route-group → primary data mapping (endpoint-level detail: `docs/arch/data-flow.md`):

| Route group | Endpoints | Primary data touched |
|-------------|-----------|----------------------|
| `conversations` | ~33 | conversations, messages, universal_messages, raw_transcript_events, thread_edits |
| `index` | 3 | indexer rebuild/status/preview; status carries phase progress + enrichment-tier counts |
| `datasets` | ~15 | datasets, dataset_entries |
| `artifacts` | ~7 | settings, runtime data dir |
| `search` | ~2 | messages_fts, conversation_vectors (KNN) |
| `projects` / `tags` / `prompts` | ~5 each | project_metadata / tag_metadata / saved_prompts |
| `llm` / `config` | ~8 | settings.app_config — LLM profiles CRUD (masked-key-safe save), model discovery + test-profile, completion |
| `memory` | ~8 | Filesystem memory dirs via `crates/claude-memory` napi — no SQLite |
| `services` | ~8 | `npl-plugin.config.yaml` (NPL plugin config) + child processes |

MCP server registration is exposed through `config` routes (rewrites of host
`mcpServers` maps — see MCP config files section).

Secrets note: LLM provider API keys live inside the `settings.app_config` JSON blob in
the local SQLite file (never committed); OAuth tokens for the memory/tobor
integrations live as JSON files in the runtime data dir. No other secret stores are used.
