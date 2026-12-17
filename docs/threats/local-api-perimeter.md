# Local API Perimeter

<!-- 〚📁:𓿈𔐶𓤼𔘚〛 Threats Local API Perimeter :: Trust boundary: local processes and browser pages vs the loopback API. -->

Trust boundary: other processes and browser contexts on the **same host** vs. the API process. Since the bind fix, the LAN is out by construction; the perimeter question is what any local process — or any web page loaded in a local browser — can do against `127.0.0.1:3100`.

## Bind scope (T-001 — closed)

`packages/api/src/index.ts:173` now calls
`serve({ fetch: app.fetch, port, hostname: "127.0.0.1" })` — adopted when the
local console started holding OAuth grants ("Never expose it on LAN
interfaces", in-code comment). Before that fix the server listened on all
interfaces; any LAN host could read transcripts and hit write routes. The
startup log still prints `http://localhost:3100`, but the restriction is now
the real socket option, not the log string.

Residual: any *local* process can still reach every route unauthenticated
(no per-route token). That is the accepted single-user posture; the T-002/T-003
write routes inherit it.

## CORS and no-preflight writes (T-006)

The global CORS middleware reflects the origin only for `localhost`/`127.0.0.1`
hostnames. This constrains *browser reads*, not scripts, and not **simple
no-preflight requests**: a page on any origin can `POST` a form/text body to
`127.0.0.1:3100` and the handler still executes server-side. Mutating routes
that accept empty or non-JSON bodies are the live vector — notably
`POST /api/index/rebuild` (empty body → full background reindex, fire-and-forget),
memory CRUD, and service start/stop. DNS rebinding additionally lets a remote
page *read* responses if the API ever relaxes CORS; today reads stay
same-origin-blocked.

**Partial mitigations verified in code**: the `/api/remote-memory` and
`/api/tobor` sub-routers enforce loopback `Host`, `Origin` allowlist
(same-origin + Vite dev server) and JSON `Content-Type` on all non-GET
requests — the rest of the main router has no equivalent check.

**Recommended**: a global `Host`/`Origin` guard (reject non-localhost forms)
in front of the router; it would close the no-preflight class for every route
at once.

## Dev health surface (T-012)

`GET /api/dev/health` (`packages/api/src/routes/dev-routes.ts`) returns a
read-only self-report: process pid/uptime/RSS/event-loop lag, LLM
availability + provider name, embeddings readiness, conversation count,
indexer status + progress, and managed-service names/pids/uptimes. It is
mounted unconditionally (`packages/api/src/index.ts:111`) — it is **not
dev-gated and is reachable in the packaged app** (the macOS host polls it via
`HealthPollCadence`/`IndexProgressTracker`). Exposed data is operational
metadata: no filesystem paths, no secrets, no conversation content. Low
severity; an env gate (`LLM_TOOLKIT_DEV_ROUTES=false`) would satisfy
least-surface purists. Its only feed, the `EventLoopMonitor`, is a single
500ms drift-sampling interval — `unref()`'d, no listening surface.

## OAuth callback surface (T-015)

`/api/remote-memory/oauth/*` and `/api/tobor/oauth/*` run authorization-code
flows against therobot.is / Tobor. Verified mitigations: PKCE with a stored
verifier, 32-byte random `state` compared timing-safely and consumed before
the code exchange, both callback paths excluded from request logs
(`packages/api/index.ts` logger filter), callback responses are minimal
static HTML with `default-src 'none'` CSP + `no-referrer`, tokens persisted
to 0600 files (`memory-oauth.json`, `tobor-oauth.json`), outbound discovery
uses a fixed-origin fetch that never follows redirects. Both routers add
loopback-host + Origin + JSON content-type guards (see T-006).

## Static SPA serving (T-016)

When `packages/web/dist` exists, `app.get("*")` serves it via `consoleAsset`:
`decodeURIComponent` → `normalize(join(root, relative))` → `startsWith(root)`
containment check. The check lacks a trailing separator, so a request path
resolving to a same-parent directory whose name shares `dist` as a prefix
could satisfy `startsWith`. Exploitability requires planting a sibling next
to `dist` (already a local write); hardening is a one-line change
(`startsWith(root + sep)`).

## Secrets in stores and responses (T-007)

`settings.app_config` (SQLite) holds provider selection + API keys; `config`
and `llm` route groups return them. Read exposure is the same-host perimeter;
accepted for a single-user local tool, but plaintext-at-rest plus
plaintext-in-response means any same-host compromise yields keys directly.

## Transcript corpus

Indexed JSONL contains full source code, paths, and pasted credentials
(frequent in agent conversations). The API offers bulk read/search/download of
all of it with no auth, and the DB duplicates it (see
[data-stores.md](data-stores.md)). Treat the API port as equivalent to shell
access — for processes on the same machine, now by explicit design.
