// 〚📁:agy-native-importer〛 Antigravity CLI (agy) importer :: per-conversation SQLite + protobuf wire walk → UniversalThread.
// Owns: protobuf wire-format decoding (pure, dependency-free), conversation db import, listing summaries read.
// Works with: indexer.ts (parseHarnessFile + listing phase), ~/.gemini/antigravity-cli.
// Invariants: listing tier reads only conversation_summaries.db (never parses payloads); best-effort message fidelity.

import Database from "better-sqlite3";
import { basename, join } from "node:path";
import { existsSync, readFileSync } from "node:fs";
import type { RawTranscriptEvent, UniversalContentBlock, UniversalMessage, UniversalThread } from "@llm-toolkit/shared";

type Obj = Record<string, unknown>;
const obj = (v: unknown): v is Obj => v !== null && typeof v === "object" && !Array.isArray(v);
const str = (v: unknown): string => typeof v === "string" ? v : "";

// ---------------------------------------------------------------------------
// Protobuf wire-format walk (pure, hand-rolled, no deps)
// ---------------------------------------------------------------------------

export interface WireField {
  fieldNumber: number;
  wireType: number;
  /** Varint (wireType 0) or 32/64-bit raw little-endian bytes (wireType 1/5). */
  value?: number | bigint;
  /** Length-delimited bytes (wireType 2). */
  bytes?: Uint8Array;
}

/** Read one base-128 varint. Returns [value, bytesRead]; null when truncated/overlong. */
export function readVarint(buf: Uint8Array, offset: number): [value: bigint, next: number] | null {
  let result = 0n;
  let shift = 0n;
  for (let i = offset; i < buf.length; i++) {
    const byte = buf[i]!;
    result |= BigInt(byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) return [result, i + 1];
    shift += 7n;
    if (shift > 63n) return null;
  }
  return null;
}

/**
 * Walk one protobuf message buffer, emitting wire fields in order.
 * Tolerates garbage: stops cleanly at the first undecodable position.
 */
export function walkWireFields(buf: Uint8Array): WireField[] {
  const fields: WireField[] = [];
  let i = 0;
  while (i < buf.length) {
    const key = readVarint(buf, i);
    if (!key) break;
    const fieldNumber = Number(key[0] >> 3n);
    const wireType = Number(key[0] & 7n);
    i = key[1];
    if (fieldNumber === 0) break;
    if (wireType === 0) {
      const v = readVarint(buf, i);
      if (!v) break;
      fields.push({ fieldNumber, wireType, value: v[0] });
      i = v[1];
    } else if (wireType === 1) {
      if (i + 8 > buf.length) break;
      fields.push({ fieldNumber, wireType, bytes: buf.slice(i, i + 8) });
      i += 8;
    } else if (wireType === 2) {
      const len = readVarint(buf, i);
      if (!len) break;
      const end = len[1] + Number(len[0]);
      if (end > buf.length) break;
      fields.push({ fieldNumber, wireType, bytes: buf.slice(len[1], end) });
      i = end;
    } else if (wireType === 5) {
      if (i + 4 > buf.length) return fields;
      fields.push({ fieldNumber, wireType, bytes: buf.slice(i, i + 4) });
      i += 4;
    } else {
      // Wire types 3/4 (groups) and 6/7 are invalid here; stop before desync.
      break;
    }
    if (fieldNumber > 100_000) break;
  }
  return fields;
}

const printableRatio = (s: string): number => {
  if (!s.length) return 0;
  let ok = 0;
  for (const ch of s) if (ch === "\n" || ch === "\t" || ch === "\r" || (ch >= " " && ch !== "\u007f")) ok++;
  return ok / s.length;
};

export interface WireString {
  path: string;
  value: string;
}

const UUIDISH = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Recursively collect UTF-8-decodable, mostly-printable strings from a payload.
 * Short identifier-like strings (uuids, hex digests) are kept but flagged via
 * their path so callers can dedupe; sub-buffers that do not decode as UTF-8
 * are descended into as nested messages.
 */
export function collectWireStrings(buf: Uint8Array, options: { minTextLength?: number; maxDepth?: number } = {}): WireString[] {
  const minTextLength = options.minTextLength ?? 25;
  const maxDepth = options.maxDepth ?? 24;
  const out: WireString[] = [];
  const visit = (buffer: Uint8Array, path: string, depth: number): void => {
    if (depth > maxDepth) return;
    for (const field of walkWireFields(buffer)) {
      if (field.wireType !== 2 || !field.bytes) continue;
      const childPath = `${path}.${field.fieldNumber}`;
      let text: string | null = null;
      try {
        const decoded = Buffer.from(field.bytes).toString("utf-8");
        // Only treat as string when round-tripping preserves the bytes (no replacement chars from invalid utf-8).
        if (!decoded.includes("\uFFFD") && printableRatio(decoded) > 0.85) text = decoded;
      } catch {
        text = null;
      }
      if (text !== null) {
        if (text.length > minTextLength || (text.length > 3 && UUIDISH.test(text.trim()))) {
          out.push({ path: childPath, value: text });
        }
        // Short strings (tool names, statuses) below minTextLength are skipped here;
        // callers that need them decode specific fields directly via walkWireFields.
      } else {
        visit(field.bytes, childPath, depth + 1);
      }
    }
  };
  visit(buf, "", 0);
  return out;
}

// ---------------------------------------------------------------------------
// Listing tier: conversation_summaries.db
// ---------------------------------------------------------------------------

export interface AgyListingEntry {
  conversationId: string;
  title: string;
  preview: string;
  stepCount: number;
  lastModified: string;
  workspace: string;
  agentName: string;
  conversationDbPath: string;
}

/** Normalize Antigravity's "YYYY-MM-DD HH:MM:SS.ffffff+00:00" into ISO; zero dates become "". */
export function normalizeAgyTimestamp(value: string): string {
  if (!value) return "";
  const iso = value.trim().replace(" ", "T");
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return "";
  // Year 1 placeholder timestamps are "no data".
  return parsed < 0 ? "" : iso;
}

/** Read the listing tier: conversation_summaries.db rows only; zero payload parsing. */
export function readAgyListings(root: string): AgyListingEntry[] {
  const dbPath = join(root, "conversation_summaries.db");
  if (!existsSync(dbPath)) return [];
  let db: Database.Database;
  try {
    db = new Database(dbPath, { readonly: true, fileMustExist: true });
  } catch {
    return [];
  }
  try {
    const rows = db.prepare(`
      SELECT conversation_id, title, preview, step_count, last_modified_time, workspace_uris, agent_name
      FROM conversation_summaries
      ORDER BY last_modified_time DESC
    `).all() as Array<{
      conversation_id: string;
      title: string;
      preview: string;
      step_count: number;
      last_modified_time: string;
      workspace_uris: string;
      agent_name: string;
    }>;
    return rows.flatMap((row) => {
      if (!row.conversation_id) return [];
      let workspace = "";
      try {
        const uris: unknown = JSON.parse(row.workspace_uris || "[]");
        const first = Array.isArray(uris) ? uris.find((u) => typeof u === "string") : undefined;
        if (typeof first === "string") workspace = first.replace(/^file:\/\//, "");
      } catch {
        // Keep empty workspace on malformed JSON.
      }
      return [{
        conversationId: row.conversation_id,
        title: row.title || row.preview.slice(0, 80) || "Imported Antigravity conversation",
        preview: row.preview,
        stepCount: typeof row.step_count === "number" ? row.step_count : 0,
        lastModified: normalizeAgyTimestamp(row.last_modified_time),
        workspace,
        agentName: row.agent_name ?? "",
        conversationDbPath: join(root, "conversations", `${row.conversation_id}.db`),
      }];
    });
  } catch {
    return [];
  } finally {
    db.close();
  }
}

/** User-prompt text for a conversation, from conversations_fts user_body chunks. */
export function readAgyUserBodies(root: string, conversationId: string): string[] {
  const dbPath = join(root, "conversation_summaries.db");
  if (!existsSync(dbPath)) return [];
  let db: Database.Database;
  try {
    db = new Database(dbPath, { readonly: true, fileMustExist: true });
  } catch {
    return [];
  }
  try {
    const rows = db.prepare(`
      SELECT user_body FROM conversations_fts
      WHERE conversation_id = ? AND user_body != ''
      ORDER BY chunk_index
    `).all(conversationId) as Array<{ user_body: string }>;
    return rows.map((r) => r.user_body);
  } catch {
    return [];
  } finally {
    db.close();
  }
}

/** User prompts for a conversation from history.jsonl (type != slash_command, matching conversationId). */
export function readAgyHistoryPrompts(root: string, conversationId: string): Array<{ display: string; timestamp: string }> {
  const historyPath = join(root, "history.jsonl");
  if (!existsSync(historyPath)) return [];
  try {
    const out: Array<{ display: string; timestamp: string }> = [];
    for (const line of readTextFile(historyPath).split(/\r?\n/)) {
      if (!line.trim()) continue;
      let parsed: Obj;
      try {
        parsed = JSON.parse(line) as Obj;
      } catch {
        continue;
      }
      if (str(parsed.conversationId) !== conversationId) continue;
      if (str(parsed.type) === "slash_command") continue;
      const display = str(parsed.display);
      if (!display.trim()) continue;
      const ts = typeof parsed.timestamp === "number" ? new Date(parsed.timestamp).toISOString() : "";
      out.push({ display, timestamp: ts });
    }
    return out;
  } catch {
    return [];
  }
}

function readTextFile(path: string): string {
  return readFileSync(path, "utf-8");
}

// ---------------------------------------------------------------------------
// Message tier: per-conversation .db steps walk
// ---------------------------------------------------------------------------

export interface AgyStepToolCall {
  callId: string;
  name: string;
  argsText: string;
  input: Obj;
}

export interface AgyStepDecoded {
  texts: string[];
  toolCalls: AgyStepToolCall[];
}

const CALL_ID_PREFIX = "call_";
const looksLikeJsonArgs = (s: string): boolean => {
  const trimmed = s.trim();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[\"")) return false;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return obj(parsed) || Array.isArray(parsed);
  } catch {
    return false;
  }
};

/**
 * Decode one step_type=132 payload: tool JSON-argument strings become tool calls
 * (paired with call_<id> + tool name metadata when present at the sibling field),
 * remaining long printable strings become text blocks. Best-effort by design.
 */
const CALL_ID_BYTES = Buffer.from(CALL_ID_PREFIX, "utf-8");
const TOOL_NAME_RE = /^[A-Za-z][A-Za-z0-9_.\-/]{0,63}$/;

export function decodeAgyStepPayload(payload: Uint8Array): AgyStepDecoded {
  const texts: string[] = [];
  const toolCalls: AgyStepToolCall[] = [];
  const seenText = new Set<string>();

  const considerText = (value: string): void => {
    const trimmed = value.trim();
    if (!trimmed || seenText.has(trimmed)) return;
    seenText.add(trimmed);
    texts.push(trimmed);
  };

  // Tool calls appear in the wild in three encodings: a complete nested
  // protobuf message (field 1 = call_<id>, 2 = tool name, 3 = JSON args);
  // scattered sibling fields in that order; or a JSON-args string next to a
  // bare id field. Track the partial id/name until args complete the call.
  let pendingCall: { id: string; name?: string } | null = null;

  const completeCall = (argsText: string): void => {
    let input: Obj = {};
    try {
      const parsed: unknown = JSON.parse(argsText.trim());
      input = obj(parsed) ? parsed : { items: parsed };
    } catch {
      input = { _raw: argsText };
    }
    if (pendingCall) {
      toolCalls.push({ callId: pendingCall.id, name: pendingCall.name ?? "unknown_tool", argsText, input });
      pendingCall = null;
      return;
    }
    const existing = toolCalls[toolCalls.length - 1];
    if (existing && !existing.argsText) {
      existing.argsText = argsText;
      existing.input = input;
    } else {
      toolCalls.push({ callId: "", name: "unknown_tool", argsText, input });
    }
  };

  const visit = (buffer: Uint8Array, path: string, depth: number): void => {
    if (depth > 24) return;
    for (const field of walkWireFields(buffer)) {
      if (field.wireType !== 2 || !field.bytes) continue;
      const childPath = `${path}.${field.fieldNumber}`;
      // A complete call triple may arrive as its own protobuf message, whether
      // or not the wrapper survives a UTF-8 decode; try it on the raw bytes.
      if (field.bytes.length <= 4096 && Buffer.from(field.bytes).includes(CALL_ID_BYTES)) {
        const triple = decodeCallTriple(field.bytes);
        if (triple) {
          pendingCall = null;
          toolCalls.push(triple);
          continue;
        }
      }
      let text: string | null = null;
      try {
        const decoded = Buffer.from(field.bytes).toString("utf-8");
        if (!decoded.includes("\uFFFD") && printableRatio(decoded) > 0.85) text = decoded;
      } catch {
        text = null;
      }
      if (text === null) {
        visit(field.bytes, childPath, depth + 1);
        continue;
      }
      // A bare call_<id> string opens a call; its name and args follow as siblings.
      if (text.startsWith(CALL_ID_PREFIX)) {
        pendingCall = { id: text };
        continue;
      }
      if (pendingCall && !pendingCall.name && TOOL_NAME_RE.test(text.trim()) && !looksLikeJsonArgs(text)) {
        pendingCall.name = text.trim();
        continue;
      }
      if (looksLikeJsonArgs(text)) {
        completeCall(text);
        continue;
      }
      considerText(text);
    }
  };

  visit(payload, "", 0);
  const trailing = pendingCall as { id: string; name?: string } | null;
  if (trailing) {
    toolCalls.push({ callId: trailing.id, name: trailing.name ?? "unknown_tool", argsText: "", input: {} });
  }
  return { texts, toolCalls };
}

function decodeCallTriple(bytes: Uint8Array): AgyStepToolCall | null {
  const fields = walkWireFields(bytes);
  const byNumber = new Map(fields.map((f) => [f.fieldNumber, f]));
  const idField = byNumber.get(1);
  const nameField = byNumber.get(2);
  const argsField = byNumber.get(3);
  if (!idField?.bytes || !nameField?.bytes || !argsField?.bytes) return null;
  const id = Buffer.from(idField.bytes).toString("utf-8");
  const name = Buffer.from(nameField.bytes).toString("utf-8");
  const argsText = Buffer.from(argsField.bytes).toString("utf-8");
  if (!id.startsWith(CALL_ID_PREFIX)) return null;
  let input: Obj = {};
  if (looksLikeJsonArgs(argsText)) {
    try {
      const parsed: unknown = JSON.parse(argsText.trim());
      if (obj(parsed)) input = parsed;
    } catch {
      input = { _raw: argsText };
    }
  } else {
    input = { _raw: argsText };
  }
  return { callId: id, name, argsText, input };
}

/**
 * Import one Antigravity conversation db into a UniversalThread.
 * Best-effort: user prompts come from history.jsonl + FTS user_body chunks;
 * assistant/tool content from a protobuf wire walk over step payloads.
 */
export function importAgyConversation(dbPath: string, root?: string): UniversalThread {
  const conversationId = basename(dbPath).replace(/\.db$/, "");
  const agyRoot = root ?? join(dbPath, "..", "..");
  const sourcePath = dbPath;

  const messages: UniversalMessage[] = [];
  const rawEvents: RawTranscriptEvent[] = [];
  let lastModified = "";
  let stepCount = 0;
  const userPrompts = readAgyHistoryPrompts(agyRoot, conversationId);
  let promptCursor = 0;

  let db: Database.Database | null = null;
  try {
    db = new Database(dbPath, { readonly: true, fileMustExist: true });
    const steps = db.prepare(`
      SELECT idx, step_type, status, step_payload
      FROM steps
      ORDER BY idx
    `).all() as Array<{ idx: number; step_type: number; status: number; step_payload: Uint8Array | null }>;
    stepCount = steps.length;

    // Attach user prompts as they are encountered by turn boundaries
    // (step_type 14/101); prompts arriving late are appended at the end.

    for (const step of steps) {
      const raw = step.step_payload ? Buffer.from(step.step_payload) : Buffer.alloc(0);
      rawEvents.push({
        id: `agy:${conversationId}:step:${step.idx}`,
        timestamp: lastModified,
        harness: "agy",
        eventType: `step_type_${step.step_type}`,
        raw: { idx: step.idx, stepType: step.step_type, status: step.status, byteLength: raw.length },
      });
      if (step.step_type === 15) {
        const metaText = collectWireStrings(raw, { minTextLength: 8 });
        const ts = metaText.map((s) => s.value).find((v) => /\d{4}-\d\d-\d\d[T ]\d\d:\d\d/.test(v));
        if (ts) lastModified = normalizeAgyTimestamp(ts) || lastModified;
        continue;
      }
      if (step.step_type === 14 || step.step_type === 101) {
        if (promptCursor < userPrompts.length) {
          const prompt = userPrompts[promptCursor++];
          messages.push({
            id: `agy:${conversationId}:prompt:${promptCursor}`,
            role: "user",
            timestamp: prompt.timestamp || lastModified,
            content: [{ type: "text", text: prompt.display }],
            provenance: { harness: "agy", sourcePath, rawIndex: step.idx },
            providerHints: { source: "history.jsonl" },
          });
        }
        continue;
      }
      if (step.step_type !== 132) continue;

      const decoded = decodeAgyStepPayload(raw);
      const blocks: UniversalContentBlock[] = [];
      for (const call of decoded.toolCalls) {
        if (call.callId) {
          blocks.push({ type: "tool_use", toolCallId: call.callId, name: call.name, input: call.input, providerType: "agy-tool-call" });
        } else {
          blocks.push({ type: "tool_use", toolCallId: `agy_tool_${call.name}:${blocks.length}`, name: call.name, input: call.input, providerType: "agy-tool-call" });
        }
      }
      for (const text of decoded.texts) blocks.push({ type: "text", text });
      if (!blocks.length) continue;
      messages.push({
        id: `agy:${conversationId}:step:${step.idx}`,
        role: "assistant",
        timestamp: lastModified,
        content: blocks,
        provenance: { harness: "agy", sourcePath, rawIndex: step.idx },
        providerHints: { stepType: step.step_type },
      });
    }
  } catch {
    // Unreadable db yields a listing-only thread.
  } finally {
    db?.close();
  }

  // Remaining unmatched prompts and FTS user_body chunks become trailing user messages.
  while (promptCursor < userPrompts.length) {
    const prompt = userPrompts[promptCursor++];
    messages.push({
      id: `agy:${conversationId}:prompt:${promptCursor}`,
      role: "user",
      timestamp: prompt.timestamp || lastModified,
      content: [{ type: "text", text: prompt.display }],
      provenance: { harness: "agy", sourcePath },
      providerHints: { source: "history.jsonl" },
    });
  }
  const userBodies = readAgyUserBodies(agyRoot, conversationId).filter((body) => !messages.some((m) => m.role === "user" && m.content.some((b) => b.type === "text" && (b as { text?: string }).text === body)));
  userBodies.forEach((body, i) => {
    messages.push({
      id: `agy:${conversationId}:fts:${i}`,
      role: "user",
      timestamp: lastModified,
      content: [{ type: "text", text: body }],
      provenance: { harness: "agy", sourcePath },
      providerHints: { source: "conversations_fts" },
    });
  });

  const summaries = readAgyListings(agyRoot).find((entry) => entry.conversationId === conversationId);
  const title = summaries?.title || userPrompts[0]?.display.slice(0, 80) || "Imported Antigravity conversation";

  return {
    id: `agy:${conversationId}`,
    harness: "agy",
    sourcePath,
    projectPath: summaries?.workspace ?? "",
    title,
    startedAt: lastModified || new Date().toISOString(),
    updatedAt: lastModified || new Date().toISOString(),
    messages,
    rawEvents,
    providerMetadata: {
      conversationId,
      stepCount,
      ...(summaries ? { preview: summaries.preview, agentName: summaries.agentName } : {}),
      nativeFormat: "agy-conversation-db",
    },
  };
}
