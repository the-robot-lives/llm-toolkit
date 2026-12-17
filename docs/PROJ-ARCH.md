# Project Architecture

<!-- 〚📁:𓾂𔁶𓆯𔀸〛 llm-toolkit Project Architecture :: Components, runtime topology, provider surface, and dev health of the local-first indexing tool. -->

## Overview

**llm-toolkit** (product names *Claude Assist* / *agent-watch-dog*) is a local-first developer tool. It indexes coding-agent conversation logs, serves them through a REST API, and lets you search, browse, edit, convert, and extract artifacts — plus enable SKILL.md packages into each harness’s install folders.

Indexing is **listing-first**: a cheap listing pass surfaces conversations (enrichment tier `listing`) so the UI is usable while full parsing, LLM enrichment, and embeddings compile in the background. Claude, Codex, Grok, and Antigravity (agy) transcripts are indexed by default.

Clients: React SPA, native macOS host (WKWebView around that SPA), Ink TUI, and one-shot CLI. Transcripts stay on disk as JSONL; SQLite is a derived index. LLM features are optional. The repo also embeds **skill-manage**, a Rust symlink linker invoked as `llm-toolkit skill …`.

Self-contained at `Portfolio/Apps/AI/llm-toolkit` (pnpm workspaces + Rust crate). No k8s/Helm deploy. `make install` wires the CLI; `make install-osx` binplaces `/Applications/LLM Toolkit.app`.

## System Diagram

```mermaid
graph TB
    subgraph Sources
        CC["Claude JSONL<br/>~/.claude/projects/"]
        CX["Codex JSONL<br/>~/.codex/sessions/"]
        GK["Grok chat_history.jsonl<br/>~/.grok/sessions/"]
        AG["Antigravity conv DBs<br/>~/.gemini/antigravity-cli/"]
        SK["SKILL.md trees<br/>categories.yaml"]
    end

    subgraph API["API — Hono :3100"]
        IDX[IndexerService]
        STO[StorageService]
        SRH[SearchService]
        EMB[EmbeddingService]
        LLM[LlmService]
        SKL[SkillsService]
        MEM[MemoryService<br/>claude-memory napi]
        SVC[ServiceSupervisor]
        IDX --> DB[(SQLite + FTS5 + vec)]
        EMB --> DB
        SRH --> DB
        STO --> DB
        SKL --> SK
        SKL --> DEST["Provider skill dirs"]
        IDX --> CC
        IDX --> CX
        IDX --> GK
        IDX --> AG
        MEM --> MD["~/.claude/projects/*/memory"]
        SVC --> NPC["npl-plugin.config.yaml<br/>+ child processes"]
    end

    subgraph Clients
        WEB["Web SPA"]
        MAC["macOS app"]
        CLI["CLI / Ink TUI"]
        BIN["bin/llm-toolkit"]
    end

    WEB -->|/api/*| API
    MAC -->|hosts SPA on :3100| WEB
    MAC -->|health / start pnpm| API
    CLI --> API
    BIN --> API
    BIN --> WEB
    BIN -->|skill| SM[skill-manage]
    SM --> SK
    SM --> DEST
```

## Core Components

| Component | Package | Purpose |
|-----------|---------|---------|
| StorageService | api | SQLite WAL: harness schema, FTS5, sqlite-vec, settings |
| IndexerService | api | Listing-first phases (listing → scan → describe → work-items → embed): JSONL/DB scan → raw events → universal + flat messages; chokidar watch; two-tier incremental LLM enrichment (content-hash skip → describe pass → work-items pass); EWMA rate + per-phase duration tracking |
| EmbeddingService | api | Local MiniLM 384-dim (`@huggingface/transformers`) |
| SearchService | api | FTS5 + semantic (cosine / sqlite-vec) |
| LlmService | api | Optional completions via named LLM profiles (Anthropic, Alibaba, OpenAI-compatible, Ollama / LM Studio / llama.cpp); model discovery + per-profile test |
| Editor / Operations | api | Versioned edits; clone, rehome, archive, tag |
| Converter / Exporter | api | Extract artifacts; export datasets |
| Harness transform / transfer | api | Claude/Codex export payloads; transfer façade still pending |
| Session workflow | api | Continue / transfer continuation stubs |
| SkillsService | api | Scan `categories.yaml` + SKILL.md; symlink enable/disable |
| ArtifactsService | api | Agents/commands file symlinks + MCP config entries |
| MemoryService | api | `/api/memory` CRUD over Claude Code project-memory dirs via Rust napi module |
| ServiceSupervisor | api | Start/stop/restart NPL plugin services (`.npl/npl-plugin.config.yaml`) |
| claude-memory | crates/ | Rust core: dependency-free memory-dir reader/writer + napi binding (`pnpm build:memory-native`) |
| ClaudeMemoryKit | apps/macos/Packages | Swift REST client for `/api/memory` (no direct FS access) |
| Hono routes | api | conversations, search, datasets, prompts, projects, tags, config, index, llm, skills, agents, commands, mcp, memory, services, dev, health |
| Dev diagnostics | api | `GET /api/dev/health` self-report: pid/uptime/RSS + event-loop lag (500 ms drift sampler), llm/embeddings/storage/indexer state, supervisor services |
| Web SPA | web | Explore, thread, edit, convert, continue, library pages, Skills/Agents/Commands/MCP, Settings; shared adaptive index-status poller, ReadinessGate pending-feature gating with ETA pills |
| macOS host | apps/macos | SwiftUI + WKWebView; probes `/api/health` and boots the API (`pnpm dev:api`, building `packages/web/dist` if missing) or attaches to an existing `:3100`; native sidebar/menus; `make install-osx`. On `develop` only. |
| CLI / TUI | cli | One-shots (`recent`, `search`, …) + full-screen Ink app |
| Shared | shared | Types, JSONL parsers, `ensureApi()` |
| skill-manage | skill-manage/ | Rust CLI/TUI symlink manager |
| bin/llm-toolkit | root | zellij-aware launcher, skill proxy, CLI dispatch |

## Data Flow

IndexerService runs phases in order — **listing → scan → describe → work-items → embed**. The listing pass walks each source cheaply (file head/tail only; for Antigravity, `conversation_summaries.db` alone) and upserts listing-tier conversation stubs (`enrichment = 'listing'`) so conversations appear before any parsing. The scan pass then fully parses changed files (raw → universal → flat messages) and LLM enrichment runs as two passes — conversation describe, then work-item extraction — over conversations whose `content_hash` changed (local-profile model preferred by default; deep window defaults to 14 days). `/api/index/status` reports additive `capabilities` (`ftsReady` / `semanticReady` / `listingReady`), enrichment `tiers` (listing/full), and honest progress (`startedAtMs`, `phaseStartedAtMs`, EWMA `ratePerSec`, per-phase `durations`). Startup does not gate the initial index on LLM/embedding warmup — those passes self-gate on readiness. Clients talk to `localhost:3100` except `llm-toolkit recent` (direct SQLite). Skills linking is filesystem-only.

Known operational costs (factual): watcher events trigger a full per-file re-parse (2 s debounce, no cross-file coalescing), the local embedding model takes ~17 s to load on first boot, and `raw_transcript_events` grows without a retention policy (under review).

→ *See [arch/data-flow.md](arch/data-flow.md)*

## Storage

SQLite at `~/.llm-toolkit/llm-toolkit.db` (`LLM_TOOLKIT_DATA_DIR`; legacy `CLAUDE_ASSIST_*` aliases). WAL; sqlite-vec optional. Tables: conversations/messages (with per-conversation `enrichment` tier, `listing` vs `full`), universal + raw layers, work items, edits, datasets, prompts, project/tag metadata, settings, FTS5, vec0. Full table/config reference: [PROJ-SCHEMA.md](PROJ-SCHEMA.md).

→ *See [arch/storage.md](arch/storage.md) and [PROJ-SCHEMA.md](PROJ-SCHEMA.md) for details*

## Multi-Harness (agent-watch-dog)

Canonical `UniversalMessage` sits between importers and exporters. Claude, Codex, Gemini, Grok, and Antigravity importers are live; **grok and agy are indexed by default** (grok: `chat_history.jsonl`, `encrypted_content` never indexed; agy: per-conversation SQLite decoded via a dependency-free protobuf wire walk). Gemini is importable but not default-indexed. OpenCode / Aider / Other remain pending. Transform exporters exist for Claude and Codex; transfer write-back is still pending.

→ *See [arch/agent-watch-dog.md](arch/agent-watch-dog.md)*

## Claude Memory

`/api/memory` exposes CRUD over Claude Code's project-memory dirs
(`~/.claude/projects/<project>/memory/`: `MEMORY.md` index + frontmatter
`slug.md` files). The **Rust** `crates/claude-memory` core (loaded via napi into
the API) solely owns filesystem semantics; the Swift `ClaudeMemoryKit` package is
a REST client that never touches the memory root. Golden fixtures pin both.

→ *Contract: [claude-memory-contract.md](claude-memory-contract.md)* · schema: [PROJ-SCHEMA.md](PROJ-SCHEMA.md)*

## Skills / Agents / Commands / MCP

Web **Skills**, **Agents**, **Commands**, and **MCP** pages (and `llm-toolkit skill` for the first three) point a canonical source tree at per-provider global and project dests (Claude, Codex, Grok, Gemini, OpenCode). Skills/agents/commands enable as symlinks; MCP writes a named server block. Disable never deletes a real copy.

→ *See [arch/skills.md](arch/skills.md)* · crate: [skill-manage/docs/PROJ-ARCH.md](../skill-manage/docs/PROJ-ARCH.md)

## Infrastructure / Runtime

| Concern | Notes |
|---------|--------|
| Deploy | Local developer tool — not a k8s service |
| CLI install | `make install` → deps, skill-manage, completions, `~/.local/bin/llm-toolkit` |
| Mac install | `make install-osx` → `/Applications/LLM Toolkit.app` (not part of `make install`) |
| API | `:3100` (`PORT` / `LLM_TOOLKIT_API_PORT`); also serves `packages/web/dist` when present |
| Vite | `:5173` (`LLM_TOOLKIT_WEB_PORT`) for hot reload |
| Data | `~/.llm-toolkit` |
| Index defaults | Claude `~/.claude/projects`, Codex `~/.codex/sessions`, Grok `~/.grok/sessions`, Antigravity `~/.gemini/antigravity-cli` |
| CORS | localhost / 127.0.0.1 origins (Vite and API-hosted SPA) |
| Bind | `127.0.0.1` loopback only — the local console holds OAuth grants and is never exposed on LAN interfaces |
| Auth | None — single-user local use |

## Key Design Decisions

- **Local-first** — search/index needs no network; LLM optional
- **Listing-first indexing** — cheap listing pass surfaces conversations while vectors/LLM enrichment compile; UI gates degrade gracefully (capabilities + tiers, ReadinessGate with ETA pills, adaptive status polling)
- **Startup never blocks on model warmup** — the initial index starts immediately; describe/embed phases self-gate on LLM/embedding readiness
- **JSONL is source of truth** — DB is derived; edits version, never mutate transcripts
- **Raw before universal** — keep provider-native events for re-parse and audit
- **Universal transfer only** — no direct provider-to-provider conversion
- **One SPA, two windows** — browser and Mac host the same React console
- **Symlink skills/agents/commands, don’t copy** — one canonical tree; per-harness dests; MCP is a config entry
- **Launcher-centric UX** — one PATH entry for web, TUI, API, and `skill`
- **Named LLM profiles over globals** — per-profile provider/baseUrl/model/key with env fallbacks; indexing prefers the default local profile
- **Rust owns memory semantics** — one normative implementation; Swift is a REST client; golden fixtures decide disputes

## Technology Stack

| Layer | Technology |
|-------|------------|
| Runtime | Node.js (tsx) |
| API | Hono + @hono/node-server |
| Database | better-sqlite3 + sqlite-vec |
| Embeddings | @huggingface/transformers (`all-MiniLM-L6-v2`) |
| LLM | @anthropic-ai/sdk + OpenAI-compatible endpoints, driven by named profiles (Anthropic, Alibaba, local servers) |
| Watch | chokidar |
| Web | React 18, Vite 6, React Router 7, Tailwind 3.4 |
| Markdown | react-markdown, KaTeX, Mermaid, syntax highlighter |
| CLI | Ink 5 |
| macOS | Swift 5.10, SwiftUI, WebKit (macOS 14+) |
| skill-manage | Rust (clap + ratatui) |
| Memory core | Rust (`crates/claude-memory`) + napi (`claude-memory-node`) |
| Swift memory client | ClaudeMemoryKit (apps/macos/Packages) |
| Packages | pnpm workspaces (`packages/*`) |
| Launcher | bash (`bin/llm-toolkit`) |

## Layout

[PROJ-LAYOUT.md](PROJ-LAYOUT.md) · [layout/api.md](layout/api.md) · [layout/cli.md](layout/cli.md) · [layout/web.md](layout/web.md) · [layout/shared.md](layout/shared.md) · [layout/macos.md](layout/macos.md)
