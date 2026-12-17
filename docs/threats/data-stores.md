# Data Stores

<!-- 〚📁:𓯧𔒆𓳚𔘩〛 Threats Data Stores :: Trust boundary: API process to files at rest; index DB sensitivity. -->

Trust boundary: the API process → files at rest that outlive it and are read by things other than this tool (backups, sync agents, other local users, future sessions).

## Index DB — sensitive at rest (T-013)

`~/.llm-toolkit/llm-toolkit.db` (WAL sidecars alongside) is no longer just a
derived index: it holds a **near-complete copy of all agent conversation
history**. `raw_transcript_events` stores the full raw record JSON for every
indexed event (~6.5 GB of the ~12 GB file observed 2026-12-17), alongside
`universal_messages`, flat `messages`, FTS, and optional vectors. Anyone or
anything that can read this one file obtains the whole corpus — source code,
pasted credentials, tool outputs — without touching the harness dirs.

Aggravating detail: the DB and WAL are mode **0644** (group/other readable),
while the OAuth token files in the same directory are 0600. Backup agents,
Time Machine, and cloud-sync folders that sweep `~` now capture the corpus in
one artifact.

`insertRawTranscriptEvents` deletes-then-reinserts per conversation; there is
**no global retention/pruning path**. Retention/shrink is under review
(owner decision pending — do not treat any prune as authorized). Cheap
hardening: `chmod 600` the db/wal files at init.

## LLM keys in `settings.app_config` (T-007)

Provider profiles and API keys live plaintext in the DB and are returned by
the config/llm route groups. Accepted for a single-user local tool; the DB
permission note above applies to them too.

## OAuth token files (T-015 context)

`~/.llm-toolkit/memory-oauth.json` and `tobor-oauth.json` store therobot.is /
Tobor OAuth tokens at mode 0600, written via temp-file + rename with
serialized refreshes. Scope-gated (`mcp:read` vs `mcp:read mcp:write`); write
calls are rejected unless the write scope is present.

## Provider stores read as data (T-014)

The indexer reads four harness stores as **untrusted-structure input**:
`~/.claude/projects` and `~/.codex/sessions` (JSONL), and the newer
`~/.grok/sessions/**/chat_history.jsonl` + `summary.json`, and
`~/.gemini/antigravity-cli/**` (`conversation_summaries.db`, per-conversation
`conversations/<id>.db` protobuf steps, `history.jsonl`). Parser posture,
verified in code:

- **JSONL paths** (`grok.ts`, `gemini.ts`): `JSON.parse` per line with
  per-line catch — torn/malformed lines are skipped, no eval, no dynamic
  code paths from content.
- **SQLite paths** (`agy.ts`): better-sqlite3 opened
  `readonly` + `fileMustExist`; all reads are prepared statements. The
  native SQLite parser on a hostile db file remains the trusted-code trust
  anchor (supply-chain class, cf. T-010).
- **Protobuf wire walk** (`walkWireFields`/`collectWireStrings`): bounds
  checked at every step, depth-capped (24), field-number-capped, stops
  cleanly at undecodable positions; string acceptance requires round-trip
  UTF-8 with >0.85 printable ratio. The `agy` import is wrapped so an
  unreadable db degrades to a listing-only thread rather than failing the
  scan.
- **Grok `encrypted_content` is never indexed or persisted**: the invariant
  is enforced in `packages/api/src/services/native/grok.ts:190-194` —
  reasoning records are sanitized *before* both message construction and the
  `rawEvents` push (the strip covers raw events, the usual leak path), and
  `__tests__/services/native-grok.test.ts:74` asserts the secret never
  appears in output. Antigravity raw events store only step metadata
  (idx/type/status/length), never payload bytes — so the corpus duplication
  does not apply to agy step payloads.

These files are attacker-*shaped* rather than attacker-controlled in the
classical sense — but transcript content is exactly where injected/malicious
material shows up (a conversation can carry a malicious "record"), so the
parsers are correctly written as if hostile.
