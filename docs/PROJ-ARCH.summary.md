# Architecture Summary

<!-- 〚📁:𔄑𓀖𓼜𔆓〛 Architecture Summary :: One-page architecture digest: clients, indexer, storage, install targets. -->

Local-first **llm-toolkit** (*Claude Assist* / *agent-watch-dog*): index coding-agent transcripts, search/browse/edit/extract, and symlink SKILL.md packages into harness folders. Clients: Hono API, React SPA, macOS WKWebView host, Ink TUI/CLI. SQLite is a derived index (FTS5 + optional sqlite-vec). Embedded **skill-manage** Rust crate. `make install` → `~/.local/bin/llm-toolkit`; `make install-osx` → `/Applications/LLM Toolkit.app`. No k8s deploy.

## Components

- **API** (Hono :3100, loopback-only bind) — IndexerService with **listing-first phases** (listing → scan → describe → work-items → embed): JSONL/DB scan → raw → universal → flat messages; chokidar watch; two-tier incremental describe + work-items passes keyed on `content_hash`; EWMA rate + per-phase duration tracking. Providers indexed by default: Claude, Codex, **Grok** (`chat_history.jsonl`; `encrypted_content` never indexed), **Antigravity/agy** (per-conversation SQLite decoded via dependency-free protobuf wire walk). Gemini importable but not default-indexed. StorageService; EmbeddingService (MiniLM); SearchService; LlmService (named LLM profiles: Anthropic, Alibaba, OpenAI-compatible, local servers; model discovery + test-profile); editor/operations; converter/exporter; harness-transform (Claude/Codex); harness-transfer + session-workflow (pending write-back); SkillsService (categories.yaml + per-provider dests); MemoryService (`/api/memory` via Rust claude-memory napi); ServiceSupervisor (NPL plugin services). Additive status surface: `/api/index/status` capabilities (ftsReady/semanticReady/listingReady), enrichment tiers (listing/full), durations; dev surface `GET /api/dev/health` (pid/uptime/RSS/event-loop lag via 500 ms drift sampler, llm/embeddings/storage/indexer/supervisor state). Startup runs the initial index without gating on LLM/embedding warmup — those passes self-gate on readiness. Also serves `packages/web/dist`.
- **Web** — Explore, thread/edit/convert/continue, projects, datasets, prompts, tags, **Skills / Agents / Commands / MCP**, settings, Safety Watch stub, style guide. `IndexStatusContext` = single shared adaptive poller (1.5 s active / 15 s idle); `ReadinessGate` dims pending features with ETA pills (`lib/eta.ts`); listing-tier rows badged; Thread polls every 5 s only while `enrichment === "listing"`. `hostBridge.ts` for the Mac host.
- **macOS** — SwiftUI + WKWebView around the same SPA; probes `/api/health`, boots the API (`pnpm dev:api`, building `packages/web/dist` if needed) or attaches to an existing `:3100`; ClaudeMemoryKit package = REST client for `/api/memory`. On `develop` only.
- **CLI** — `recent` (direct DB), `search`, `list`, `show`, `index`; full Ink TUI.
- **Shared** — types, JSONL parsers, `ensureApi()`.
- **skill-manage** — Rust symlink enable/disable/audit + catalog; `llm-toolkit skill …`.
- **bin/llm-toolkit** — zellij-aware API+web launcher, skill proxy, CLI dispatch.

## Data / Storage / Skills

- Index: **listing pass first** (cheap head/tail probes → `enrichment='listing'` stubs so the UI works immediately) → raw events → universal → flat messages (+ FTS / optional vectors); full parse replaces stubs.
- Progress: honest `startedAtMs` / `phaseStartedAtMs` / EWMA `ratePerSec` / per-phase `durations`.
- DB: `~/.llm-toolkit/llm-toolkit.db` (WAL; sqlite-vec degrades; `conversations.enrichment` marks tier).
- Defaults: Claude `~/.claude/projects`, Codex `~/.codex/sessions`, Grok `~/.grok/sessions`, Antigravity `~/.gemini/antigravity-cli`.
- Known costs (factual): watcher events trigger full per-file re-parses (no cross-file coalescing); ~17 s embedding-model boot; `raw_transcript_events` growth unbounded (retention under review).
- CORS: localhost origins. Auth: none.
- Skills/agents/commands/MCP: same providers and targeting; skills+agents+commands symlink, MCP writes config entries.

## Key Decisions

- Local-first SQLite + local embeddings; external LLM optional
- **Listing-first indexing**: conversations surface before vectors/LLM enrichment compile; UI gates degrade gracefully
- **Startup never blocks on model warmup**: describe/embed phases self-gate on readiness
- JSONL source of truth; non-destructive versioned edits
- Raw retained before universal; transfer via Universal only; secrets (e.g. Grok `encrypted_content`) stripped before raw persistence
- One SPA hosted by browser and Mac
- Symlink skills from one source tree; never copy
- One PATH entry for web, TUI, API, and skill management
- Rust owns Claude-memory FS semantics; Swift is a REST client (contract: docs/claude-memory-contract.md)

## Stack (short)

Node/tsx · Hono · better-sqlite3 + sqlite-vec · MiniLM · React/Vite/Tailwind · Ink · SwiftUI/WKWebView · Rust skill-manage + claude-memory (napi) · pnpm workspaces
