# packages/api — REST API Server

<!-- 〚📁:𓘉𔙋𓌠𓿯〛 packages api Layout :: REST API server package layout: routes, services, native provider adapters. -->

Hono server: lists/indexes/searches conversations (SQLite + FTS5 + sqlite-vec) across agent
harnesses (claude, codex, gemini, grok, agy), imports/exports portable conversations, symlinks
SKILL.md packages, and serves Claude project-memory CRUD (Rust `claude-memory` napi) plus
remote-memory/tobor integrations. Listens on `:3100` and, when present, serves `packages/web/dist`.

```
api/
├── src/
│   ├── index.ts                    # Hono app assembly; mounts all /api/* route groups
│   ├── routes/
│   │   ├── conversations.ts             # /api/conversations — CRUD, threads, messages
│   │   ├── conversation-portability.ts  # /api/conversations — portable export/import + validation
│   │   ├── search.ts                    # /api/search
│   │   ├── index-routes.ts              # /api/index — rebuild + status
│   │   ├── dev-routes.ts                # /api/dev/health — process/indexer/service self-report
│   │   ├── config.ts                    # GET/PATCH /config (incl. skills targeting)
│   │   ├── datasets.ts
│   │   ├── projects.ts
│   │   ├── prompts.ts
│   │   ├── tags.ts
│   │   ├── llm.ts
│   │   ├── artifacts.ts                 # shared catalog/apply for skills, agents, commands, mcp
│   │   ├── skills.ts                    # /api/skills alias
│   │   ├── services.ts                  # NPL plugin config + service-supervisor start/stop
│   │   ├── memory.ts                    # /api/memory — claude-memory napi CRUD
│   │   ├── memory-types.ts              # memory route DTOs
│   │   ├── remote-memory.ts             # /api/remote-memory — tobor-memory OAuth + memory CRUD/search
│   │   ├── memory-extraction.ts         # /api/memory-extraction — scan → propose → commit memories
│   │   └── tobor.ts                     # /api/tobor — tobor app OAuth/link + org/project discovery
│   ├── services/
│   │   ├── indexer.ts                   # phases listing→scan→describe→work-items→embed; grok/agy import;
│   │   │                                #   listing-tier stubs (enrichment='listing') before full parse
│   │   ├── source-roots.ts              # resolves harness source roots (~/.claude, ~/.codex, ~/.gemini, ~/.grok, …)
│   │   ├── native/                      # per-harness native importers → UniversalThread
│   │   │   ├── claude.ts                #   Claude Code JSONL
│   │   │   ├── codex.ts                 #   Codex rollout format
│   │   │   ├── codex-reader.ts          #   Codex history reader (inherited/paginated)
│   │   │   ├── gemini.ts                #   Gemini CLI
│   │   │   ├── grok.ts                  #   Grok Build chat_history.jsonl (+ listing entries)
│   │   │   └── agy.ts                   #   Antigravity per-conversation SQLite + protobuf walk
│   │   ├── conversation-portability.ts  # portable export/import (hardlink-safe writes)
│   │   ├── conversation-validator.ts    # portable + native compatibility validation reports
│   │   ├── conversation-compact.ts      # LLM conversation compaction
│   │   ├── project-catalog.ts           # per-transcript project resolution (ignores NPL_ORG/NPL_PROJECT)
│   │   ├── embeddings.ts
│   │   ├── search.ts
│   │   ├── llm.ts
│   │   ├── converter.ts
│   │   ├── editor.ts
│   │   ├── exporter.ts
│   │   ├── harness-transfer.ts
│   │   ├── harness-transform.ts
│   │   ├── operations.ts
│   │   ├── session-workflow.ts
│   │   ├── skills.ts                    # SKILL.md scan + symlink
│   │   ├── artifacts.ts                 # agents/commands/mcp + shared targeting
│   │   ├── mcp-config.ts                # JSON/TOML MCP enable/disable
│   │   ├── service-supervisor.ts        # child-process lifecycle for services routes
│   │   ├── event-loop-monitor.ts        # 500ms event-loop lag sampling for /api/dev/health
│   │   ├── remote-memory.ts             # token-authed tobor-memory client/store
│   │   ├── memory-extraction.ts         # LLM memory proposals from conversation text
│   │   ├── tobor.ts                     # tobor app OAuth + org/project client
│   │   └── storage.ts
│   └── __tests__/
├── native/                         # claude-memory napi binding (index.js/index.d.ts tracked;
│                                   # *.node built via pnpm build:memory-native, gitignored)
├── package.json
└── tsconfig.json
```
