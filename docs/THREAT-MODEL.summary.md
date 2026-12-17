# Threat Model — Summary

<!-- 〚📁:𔂲𔑔𓜧𓑷〛 Threat Model Summary :: Condensed threat model: bind scope, write surface, crown jewels. -->

Single-user local tool with an **unauthenticated loopback API** (binds
`127.0.0.1` since the OAuth-console hardening — LAN exposure closed) whose
write surface reaches agent-trusted files: harness MCP configs
(`~/.claude.json`), project-memory dirs, symlinked skill trees, and a
supervisor that spawns arbitrary commands. It ingests four harness stores
(Claude, Codex, **Grok `~/.grok/sessions`**, **Antigravity
`~/.gemini/antigravity-cli`**) and duplicates nearly all of it into
`~/.llm-toolkit/llm-toolkit.db`. Crown jewels: the transcript corpus (source
code + pasted secrets, now ~12 GB in one 0644 file), LLM keys in
`settings.app_config`, harness config files, therobot.is/Tobor OAuth tokens.

Register: 3 mitigated · 7 partial · 5 open · 1 accepted (T-001..T-016).

- **T-001 High/mitigated** — API now binds `127.0.0.1`
  (`packages/api/src/index.ts:173`). LAN read/write exposure closed.
- **T-002 High/partial** — ServiceSupervisor spawns arbitrary commands from
  `npl-plugin.config.yaml`; start/stop routes unauthenticated. RCE-by-design.
- **T-003 High/partial** — MCP config rewrites can point harness agents at an
  attacker-controlled server; no URL/command allowlisting.
- **T-004 Medium/partial** — `/api/memory` project segment not validated
  against `..` (slug is); possible one-level escape — flagged for fix + test.
- **T-005 Medium/partial** — memory files are agent-consumed → persistent
  prompt-injection channel.
- **T-006 Medium/open** — no Host/Origin validation on the main router; a
  same-host page can fire no-preflight writes (e.g. `POST /api/index/rebuild`
  with an empty form body). Scope narrowed to same-host by the T-001 bind;
  `/api/remote-memory` + `/api/tobor` sub-routers do check Origin + JSON
  content-type.
- **T-007 Medium/accepted** — LLM keys plaintext in SQLite + API responses.
- **T-008 Low/mitigated** — `skill-manage/` symlinks refuse real-path removal,
  verify targets within managed sources.
- **T-009 Low/open** — no audit trail of writes.
- **T-010 Low/partial** — pnpm deps, locally rebuilt napi `.node`, model
  download.
- **T-011 Low/partial** — dev-only CDN widget: the Vite dev server
  (localhost:5173 gate) injects the SRI-pinned tobor-kit annotate.js v1.1.0
  from cdn.derobot.is.
- **T-012 Low/open** — `GET /api/dev/health` mounted unconditionally
  (packaged app too): read-only self-report — pid/uptime/RSS/event-loop lag,
  LLM provider name, conversation count, indexer progress, service pids. No
  paths, secrets, or content.
- **T-013 Medium/open** — index DB is a near-complete corpus copy at rest
  (`raw_transcript_events` ~6.5 GB of ~12 GB), mode 0644 — one file captures
  everything for backups/sync/other local users. Retention/shrink under
  review; token files are 0600, the DB is not.
- **T-014 Low/partial** — grok/agy ingest parses untrusted-structure stores
  (JSONL, SQLite via better-sqlite3, hand-rolled protobuf). Mitigations:
  readonly opens, per-line JSON catch, bounds/depth-capped wire walker. Grok
  `encrypted_content` is stripped before persistence (messages *and*
  raw events) and covered by test.
- **T-015 Low/mitigated** — OAuth code callbacks (remote-memory, tobor):
  PKCE + 32-byte state, timing-safe compare, state consumed before exchange,
  codes excluded from request logs, CSP/no-referrer pages, 0600 token files,
  loopback-host + Origin guards.
- **T-016 Low/open** — SPA static handler `startsWith(root)` lacks a path
  separator; `../<sibling-prefix>` can reach same-parent files. Hardening.

Residual risk: loopback bind is now *enforced*, restoring the assumption the
other acceptances rest on. Remaining cheap wins: Host/Origin validation on
the main router (T-006), corpus retention/perm decision (T-013).

Details: docs/threats/local-api-perimeter.md · docs/threats/fs-write-surface.md · docs/threats/data-stores.md
