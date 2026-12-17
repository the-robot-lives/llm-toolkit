# Threat Model

<!-- 〚📁:𔆎𓆢𓞓𔕀〛 llm-toolkit Threat Model :: Threat catalog: loopback perimeter, write surface, data stores at rest, crown jewels. -->

## Overview

**llm-toolkit** is a single-user, local-first developer tool — but it is a *network-listening process with unauthenticated write access to some of the most security-sensitive files on the machine*: Claude Code / Codex harness configs (`~/.claude.json` MCP entries), project-memory dirs consumed by agents, symlinked skill/agent/command packages, and a process supervisor that spawns arbitrary commands. The crown jewels are (1) indexed transcripts — full source code and pasted secrets, now duplicated into the index DB (`raw_transcript_events`), (2) LLM provider API keys in `settings.app_config`, (3) the harness config files that control what code agents execute, and (4) OAuth tokens for the therobot.is memory and Tobor project services.

Trust boundaries: **other local processes/browser ↔ loopback API** (the API now binds `127.0.0.1` only — LAN is out by construction) and **API ↔ filesystem/harness configs**. There is no authn/authz anywhere in the API by design (single-user local tool), so the model concentrates on (a) what a *same-host* unauthenticated caller (any local process, or a drive-by browser page) can reach, and (b) which filesystem writes are agent-consumed and therefore prompt-injection-relevant. The index DB is now a **near-complete copy of all agent conversation history** and is treated as sensitive-at-rest in its own right.

Grounding: components and data flow per [PROJ-ARCH.md](PROJ-ARCH.md); implementing directories per [PROJ-LAYOUT.md](PROJ-LAYOUT.md); data shapes per [PROJ-SCHEMA.md](PROJ-SCHEMA.md).

## Attack Surface

```mermaid
graph LR
    BROWSER["Same-host browser<br/>(localhost origins, CORS)"] -->|/api/*| API
    PROC["Other local processes<br/>(loopback only since bind fix)"] -->|/api/*| API
    PAGE["Remote web page"] -.->|"no-preflight POSTs to<br/>127.0.0.1:3100 (T-006)"| API
    WEB -.->|"dev server only (localhost:5173):<br/>SRI-pinned tobor-kit annotate.js"| CDN["cdn.derobot.is"]
    MAC["macOS host app"] -->|"polls /api/dev/health"| API
    CLI["CLI / TUI"] --> DB

    subgraph API["Hono API :3100 (127.0.0.1) — NO AUTH"]
        ROUTES["~95 routes incl. write routes"]
        DEV["/api/dev/health<br/>(read-only self-report)"]
        OAUTH["/api/remote-memory + /api/tobor<br/>OAuth code callbacks"]
        SUP["ServiceSupervisor<br/>spawn()"]
        MEM["/api/memory<br/>claude-memory napi"]
        SKL["SkillsService<br/>symlinks"]
        MCPW["mcp-config.ts<br/>rewrites ~/.claude.json etc."]
    end

    SRC["Untrusted harness stores:<br/>~/.claude/projects, ~/.codex/sessions,<br/>~/.grok/sessions (chat_history.jsonl),<br/>~/.gemini/antigravity-cli (SQLite+protobuf)"] -->|"watch + parse"| API
    API --> DB[("~/.llm-toolkit/llm-toolkit.db<br/>~12 GB corpus copy (0644)<br/>incl. LLM keys in app_config")]
    API -->|PKCE OAuth| EXT["therobot.is / tobor.dev<br/>(tokens in 0600 files)"]
    SUP --> PROC2["Child processes<br/>(arbitrary command)"]
    MEM --> MEMDIR["~/.claude/projects/*/memory<br/>→ consumed by Claude Code"]
    SKL --> DEST["Provider skill/agent/command dirs"]
    MCPW --> HCFG["~/.claude.json, *.mcp.json, TOML<br/>→ controls agent MCP servers"]
    API -.optional.-> LLMEXT["LLM provider APIs<br/>(keys egress)"]
```

→ *Full enumeration: [threats/local-api-perimeter.md](threats/local-api-perimeter.md) · [threats/fs-write-surface.md](threats/fs-write-surface.md) · [threats/data-stores.md](threats/data-stores.md)*

## Vulnerability Register

| ID | Severity | STRIDE | Component | Status |
|----|----------|--------|-----------|--------|
| T-001 | High | Info disclosure | API bound all interfaces (`serve({port})`, no hostname) — transcripts + config readable/writable from LAN | **Mitigated** — `serve({ hostname: "127.0.0.1" })` (`packages/api/src/index.ts:173`), adopted when OAuth grants moved into the local console |
| T-002 | High | Elevation of privilege | ServiceSupervisor executes arbitrary `command` from `npl-plugin.config.yaml`; `/api/services/:name/start` is unauthenticated | Partial — config schema/name validated; RCE-by-design, no auth on trigger |
| T-003 | High | Tampering | MCP config rewrites can register a server entry that points harness agents at an attacker-controlled endpoint (credential/tool exfil) | Partial — only on user action via UI; no origin/allowlist verification of URLs |
| T-004 | Medium | Tampering / Info disclosure | `/api/memory` project path segment is not validated against `..` (`memory_dir = root.join(project)/memory`, `crates/claude-memory/src/ops.rs:90`); slug validation exists in Rust | Partial — slug `..` blocked; project segment escape unverified |
| T-005 | Medium | Tampering | Memory files are consumed by Claude Code agents — poisoned memory = persistent prompt injection surviving sessions | Partial — write surface is the local API only (now loopback-bound); no content provenance |
| T-006 | Medium | Spoofing | No `Host`/`Origin` validation on the main router: same-host pages can fire no-preflight writes (e.g. `POST /api/index/rebuild` accepts an empty/form body and starts a full reindex; memory CRUD, service start) | **Open** — scope narrowed to same-host browser by the T-001 bind; `/api/remote-memory` + `/api/tobor` sub-routers *do* enforce Origin + JSON content-type |
| T-007 | Medium | Info disclosure | LLM provider API keys stored plaintext in `settings.app_config` (SQLite) and returned by config/llm routes | Accepted (local tool; single-user `~` perms) — documented |
| T-008 | Low | Tampering | Symlink enable/disable of skills/agents/commands | Mitigated — `skill-manage/` refuses to remove real paths, verifies targets stay within managed sources, never deletes real copies |
| T-009 | Low | Repudiation | No audit log of edits, memory writes, config rewrites | Open (accepted for local tool) |
| T-010 | Low | Supply chain | pnpm deps, prebuilt napi `.node` binaries, transformers model download | Partial — lockfile committed; `.node` artifacts gitignored/rebuilt locally |
| T-011 | Low | Supply chain | Dev-only CDN embed: `packages/web/index.html` injects the tobor-kit annotate widget (v1.1.0, SRI `sha384`) from cdn.derobot.is when the Vite dev server runs on localhost:5173 | Partial — SRI + `crossorigin` pin, localhost+port gate; dev machines only |
| T-012 | Low | Info disclosure | `GET /api/dev/health` is mounted unconditionally (packaged app included, not dev-gated): exposes pid, uptime, RSS, event-loop lag, LLM provider name, conversation count, indexer progress, managed-service names/pids | Open — read-only, no paths/secrets/content; loopback-bound; optional env gate suggested |
| T-013 | Medium | Info disclosure | Index DB is a near-complete copy of all agent conversation history at rest (`raw_transcript_events` ~6.5 GB of the ~12 GB `llm-toolkit.db`), mode 0644 — one file captures the whole corpus for backups/sync/other local users | **Open** — retention/shrink under review (owner decision pending); token files are 0600, DB is not |
| T-014 | Low | Tampering / DoS | New providers parse untrusted-structure stores: grok JSONL, Antigravity SQLite via better-sqlite3 + hand-rolled protobuf walk (`agy.ts`) | Partial — readonly SQLite opens, per-line JSON catch (torn lines), bounds/depth-capped wire walker; native SQLite parser on hostile db files remains trusted code |
| T-015 | Low | Spoofing | OAuth authorization-code callbacks (`/api/remote-memory/oauth/callback`, `/api/tobor/oauth/callback`) receive codes over the local API | **Mitigated** — PKCE + 32-byte random state, timing-safe compare, state consumed before exchange, codes excluded from request logs, CSP/no-referrer callback pages, 0600 token files, loopback-host + Origin + JSON guards on both routers |
| T-016 | Low | Info disclosure | SPA static handler `consoleAsset` guards with `candidate.startsWith(root)` without a trailing separator — a `../<sibling-prefix>` path can resolve to a same-parent sibling of `web/dist` | Open — hardening: check `startsWith(root + sep)` or path-relative containment |

## Mitigation Coverage

3 mitigated · 7 partial · 5 open · 1 accepted. The headline change this sweep: **T-001 closed** — the API no longer listens on LAN interfaces, which converts every "anyone on the network" exposure into a same-host one. The open set is now: no Host/Origin validation on the main router (T-006), no audit trail (T-009), the ungated dev-health self-report (T-012), corpus-at-rest retention (T-013), and the static-handler path nit (T-016).

## Residual Risk

Accepted: plaintext keys in local SQLite (T-007), no audit trail (T-009). Both remain single-user-local trade-offs. The loopback bind (T-001) restored the assumption the other acceptances rest on. Not yet fixed: Host/Origin validation on the main router (T-006) — cheap and would close drive-by no-preflight writes; the 12 GB corpus file at 0644 (T-013) — retention/shrink decision pending, and its perms should match the 0600 used for OAuth token files.

→ *Control details: [threats/local-api-perimeter.md](threats/local-api-perimeter.md) · [threats/fs-write-surface.md](threats/fs-write-surface.md) · [threats/data-stores.md](threats/data-stores.md)*
