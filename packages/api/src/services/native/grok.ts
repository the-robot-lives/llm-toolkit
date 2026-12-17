// 〚📁:grok-native-importer〛 Grok (Grok Build CLI) native importer :: chat_history.jsonl → UniversalThread.
// Owns: grok transcript parsing (system/user/reasoning/assistant/tool_result records), listing entries,
//       plus the incremental tail importer (importGrokTailRecords) for append-only resumes.
// Works with: indexer.ts (parseHarnessFile), tail.ts (TailParseResult shape + dispatch).
// Invariants: never index encrypted_content — reasoning records are sanitized before any persist,
//       tail imports included; ids derive from absolute record indices and stay stable across resumes;
//       grok logs tolerate torn lines, so the tail importer skips them instead of failing.
// Refreshed: tail-resume support (Lane A perf fan-out, 2026-12-17).

import { createHash } from "node:crypto";
import { basename, dirname, join } from "node:path";
import { existsSync, readFileSync } from "node:fs";
import type { RawTranscriptEvent, UniversalContentBlock, UniversalMessage, UniversalThread } from "@llm-toolkit/shared";
import type { TailParseResult } from "./tail.ts";

type Obj = Record<string, unknown>;
const obj = (v: unknown): v is Obj => v !== null && typeof v === "object" && !Array.isArray(v);
const str = (v: unknown): string => typeof v === "string" ? v : "";
const safeJson = (value: string): unknown => {
  try { return JSON.parse(value); } catch { return undefined; }
};

/** Directory names under a grok sessions root are percent-encoded cwds (%2F = "/"). */
export function decodeGrokProjectPath(sessionDir: string): string {
  const encoded = basename(dirname(sessionDir));
  try {
    const decoded = decodeURIComponent(encoded);
    return decoded.startsWith("/") ? decoded : `/${decoded}`;
  } catch {
    return `/${encoded.replaceAll("%2F", "/")}`;
  }
}

export interface GrokSessionSummary {
  info?: { id?: unknown; cwd?: unknown };
  session_summary?: unknown;
  created_at?: unknown;
  updated_at?: unknown;
  num_chat_messages?: unknown;
  current_model_id?: unknown;
  session_kind?: unknown;
}

/** Read the session's summary.json when present; returns null for unreadable/missing files. */
export function readGrokSessionSummary(chatHistoryPath: string): GrokSessionSummary | null {
  const summaryPath = join(dirname(chatHistoryPath), "summary.json");
  if (!existsSync(summaryPath)) return null;
  try {
    const parsed: unknown = JSON.parse(readFileSync(summaryPath, "utf-8"));
    return obj(parsed) ? parsed as GrokSessionSummary : null;
  } catch {
    return null;
  }
}

export interface GrokToolCall {
  id: string;
  name: string;
  input: Obj;
  providerRaw: unknown;
}

/** Parse an assistant tool_calls array (openai-style entries; string arguments become input JSON). */
export function grokToolCalls(value: unknown): GrokToolCall[] {
  if (!Array.isArray(value)) return [];
  const calls: GrokToolCall[] = [];
  for (const raw of value) {
    if (!obj(raw)) continue;
    const fn = obj(raw.function) ? raw.function : {};
    const id = str(raw.id) || `synth_${createHash("sha256").update(JSON.stringify(raw)).digest("hex").slice(0, 16)}`;
    const name = str(fn.name) || str(raw.name) || str(raw.type) || "unknown_tool";
    let input: Obj = {};
    const rawArgs = raw.arguments ?? fn.arguments;
    if (typeof rawArgs === "string") {
      const parsed: unknown = safeJson(rawArgs);
      input = obj(parsed) ? parsed : { _raw: rawArgs };
    } else if (obj(rawArgs)) {
      input = rawArgs;
    }
    calls.push({ id, name, input, providerRaw: raw });
  }
  return calls;
}

export function grokMessageId(sourcePath: string, rawIndex: number): string {
  return `grok:${createHash("sha256").update(`${sourcePath}:${rawIndex}`).digest("hex").slice(0, 16)}`;
}

export function grokUserText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((part) => (obj(part) && typeof part.text === "string" ? part.text : "")).filter(Boolean).join("\n");
}

export function reasoningSummaryText(value: unknown): string {
  if (typeof value === "string") return value;
  if (!Array.isArray(value)) return "";
  return value.map((part) => {
    if (typeof part === "string") return part;
    if (obj(part)) return str(part.text) || str(part.summary) || "";
    return "";
  }).filter(Boolean).join("\n");
}

function firstUserText(messages: UniversalMessage[]): string {
  const first = messages.find((m) => m.role === "user");
  if (!first) return "";
  return first.content
    .filter((b) => b.type === "text")
    .map((b) => (b as { text?: string }).text ?? "")
    .join(" ")
    .slice(0, 120);
}

export function isoOr(primary: string, fallback: string): string {
  const candidate = primary || fallback;
  return candidate && Number.isFinite(Date.parse(candidate)) ? candidate : new Date().toISOString();
}

/**
 * Parse one Grok chat_history.jsonl transcript into a UniversalThread.
 *
 * Tolerant of unknown record types and torn lines; summary.json next to the
 * transcript supplies identity/title when the log itself lacks them.
 */
export function importGrokConversation(input: string, sourcePath: string): UniversalThread {
  const records: Obj[] = [];
  for (const line of input.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const parsed: unknown = JSON.parse(line);
      if (obj(parsed)) records.push(parsed);
    } catch {
      // Skip malformed lines; grok append-only logs may contain torn writes.
    }
  }

  const summary = readGrokSessionSummary(sourcePath);
  const sessionId = str(summary?.info?.id) || basename(dirname(sourcePath));
  const cwd = str(summary?.info?.cwd) || decodeGrokProjectPath(sourcePath);
  const firstTimestamp = records.find((r) => typeof r.timestamp === "string");
  const createdIso = isoOr(str(summary?.created_at), str(firstTimestamp?.timestamp));
  const updatedIso = isoOr(str(summary?.updated_at), createdIso);

  const messages: UniversalMessage[] = [];
  const rawEvents: RawTranscriptEvent[] = [];
  const pendingCalls = new Map<string, string>();

  for (const [rawIndex, record] of records.entries()) {
    const type = str(record.type);
    rawEvents.push({
      id: `grok:${createHash("sha256").update(`${sourcePath}:event:${rawIndex}`).digest("hex").slice(0, 16)}`,
      timestamp: isoOr(str(record.timestamp), createdIso),
      harness: "grok",
      eventType: type || "unknown",
      raw: record,
    });

    switch (type) {
      case "system": {
        const text = str(record.content);
        if (!text.trim()) break;
        messages.push({
          id: grokMessageId(sourcePath, rawIndex),
          role: "system",
          timestamp: createdIso,
          content: [{ type: "text", text, providerHints: { grokRecordType: "system" } }],
          provenance: { harness: "grok", sourcePath, rawIndex },
          providerRaw: record,
        });
        break;
      }
      case "user": {
        const synthetic = "synthetic_reason" in record;
        const text = grokUserText(record.content);
        if (!text.trim() && !synthetic) break;
        messages.push({
          id: grokMessageId(sourcePath, rawIndex),
          role: "user",
          timestamp: createdIso,
          content: text.trim()
            ? [{ type: "text", text, providerHints: { synthetic, grokRecordType: "user" } }]
            : [],
          provenance: { harness: "grok", sourcePath, rawIndex },
          providerHints: {
            synthetic,
            ...(synthetic ? { syntheticReason: str(record.synthetic_reason) } : {}),
          },
          providerRaw: record,
        });
        break;
      }
      case "reasoning": {
        const thinking = reasoningSummaryText(record.summary);
        if (!thinking.trim()) break; // encrypted_content is intentionally never indexed
        // Strip encrypted_content from everything we persist (rawEvents included).
        const { encrypted_content: _omit, ...sanitized } = record;
        void _omit;
        rawEvents[rawEvents.length - 1] = { ...rawEvents[rawEvents.length - 1]!, raw: sanitized };
        messages.push({
          id: grokMessageId(sourcePath, rawIndex),
          role: "assistant",
          timestamp: createdIso,
          content: [{ type: "thinking", thinking, providerType: "grok-reasoning-summary", providerRaw: sanitized }],
          provenance: { harness: "grok", sourcePath, rawIndex },
          providerRaw: sanitized,
        });
        break;
      }
      case "assistant": {
        const blocks: UniversalContentBlock[] = [];
        const text = str(record.content);
        if (text.trim()) blocks.push({ type: "text", text });
        for (const call of grokToolCalls(record.tool_calls)) {
          pendingCalls.set(call.id, call.name);
          blocks.push({ type: "tool_use", toolCallId: call.id, name: call.name, input: call.input, providerType: "grok-tool-call", providerRaw: call.providerRaw });
        }
        if (!blocks.length) break;
        messages.push({
          id: grokMessageId(sourcePath, rawIndex),
          role: "assistant",
          timestamp: createdIso,
          content: blocks,
          model: str(record.model_id) || undefined,
          provenance: { harness: "grok", sourcePath, rawIndex },
          providerHints: { reasoningEffort: str(record.reasoning_effort) || undefined },
          providerRaw: record,
        });
        break;
      }
      case "tool_result": {
        const callId = str(record.tool_call_id);
        const content = str(record.content);
        if (!callId && !content) break;
        messages.push({
          id: grokMessageId(sourcePath, rawIndex),
          role: "tool",
          timestamp: createdIso,
          content: [{
            type: "tool_result",
            toolCallId: callId,
            content,
            isError: record.is_error === true,
            providerType: "grok-tool-result",
            providerRaw: record,
          }],
          provenance: { harness: "grok", sourcePath, rawIndex },
          providerHints: { toolName: pendingCalls.get(callId) },
          providerRaw: record,
        });
        break;
      }
      default:
        break;
    }
  }

  const title = str(summary?.session_summary)
    || firstUserText(messages)
    || "Imported Grok conversation";

  return {
    id: `grok:${sessionId}`,
    harness: "grok",
    sourcePath,
    projectPath: cwd,
    title,
    startedAt: createdIso,
    updatedAt: updatedIso,
    messages,
    rawEvents,
    providerMetadata: {
      sessionId,
      tailResume: { recordCount: records.length, contentRecordCount: 0 },
      ...(str(summary?.current_model_id) ? { model: str(summary?.current_model_id) } : {}),
      ...(str(summary?.session_kind) ? { sessionKind: str(summary?.session_kind) } : {}),
      ...(typeof summary?.num_chat_messages === "number" ? { numChatMessages: summary.num_chat_messages } : {}),
      nativeFormat: "grok-chat-history-jsonl",
    },
  };
}

/**
 * Incremental tail import for append-only chat_history.jsonl files: converts
 * complete tail lines to messages/events with absolute record indices derived
 * from the caller's persisted base, so ids match a full reparse exactly.
 * Tolerant like importGrokConversation: torn/malformed lines are skipped,
 * never fatal. encrypted_content is stripped from reasoning records before
 * anything is persisted (rawEvents included).
 */
export function importGrokTailRecords(lines: string[], sourcePath: string, baseRecordIndex: number, _baseContentIndex: number): TailParseResult {
  const records: Obj[] = [];
  let recordCount = 0;
  for (const line of lines) {
    if (!line.trim()) continue;
    try {
      const parsed: unknown = JSON.parse(line);
      if (obj(parsed)) {
        records.push(parsed);
        recordCount++;
      }
    } catch {
      // Skip malformed lines; grok append-only logs may contain torn writes.
    }
  }

  const summary = readGrokSessionSummary(sourcePath);
  const createdIso = isoOr(str(summary?.created_at), str(records.find((r) => typeof r.timestamp === "string")?.timestamp) || new Date().toISOString());
  const events: RawTranscriptEvent[] = [];
  const messages: UniversalMessage[] = [];
  const pendingCalls = new Map<string, string>();

  for (const [localIndex, record] of records.entries()) {
    const rawIndex = baseRecordIndex + localIndex;
    const type = str(record.type);
    let raw: unknown = record;
    if (type === "reasoning") {
      // Strip encrypted_content from everything we persist (rawEvents included).
      const { encrypted_content: _omit, ...sanitized } = record;
      void _omit;
      raw = sanitized;
    }
    events.push({
      id: `grok:${createHash("sha256").update(`${sourcePath}:event:${rawIndex}`).digest("hex").slice(0, 16)}`,
      timestamp: isoOr(str(record.timestamp), createdIso),
      harness: "grok",
      eventType: type || "unknown",
      raw,
    });

    switch (type) {
      case "system": {
        const text = str(record.content);
        if (!text.trim()) break;
        messages.push({
          id: grokMessageId(sourcePath, rawIndex),
          role: "system",
          timestamp: createdIso,
          content: [{ type: "text", text, providerHints: { grokRecordType: "system" } }],
          provenance: { harness: "grok", sourcePath, rawIndex },
          providerRaw: record,
        });
        break;
      }
      case "user": {
        const synthetic = "synthetic_reason" in record;
        const text = grokUserText(record.content);
        if (!text.trim() && !synthetic) break;
        messages.push({
          id: grokMessageId(sourcePath, rawIndex),
          role: "user",
          timestamp: createdIso,
          content: text.trim()
            ? [{ type: "text", text, providerHints: { synthetic, grokRecordType: "user" } }]
            : [],
          provenance: { harness: "grok", sourcePath, rawIndex },
          providerHints: {
            synthetic,
            ...(synthetic ? { syntheticReason: str(record.synthetic_reason) } : {}),
          },
          providerRaw: record,
        });
        break;
      }
      case "reasoning": {
        const thinking = reasoningSummaryText(record.summary);
        if (!thinking.trim()) break; // encrypted_content is intentionally never indexed
        messages.push({
          id: grokMessageId(sourcePath, rawIndex),
          role: "assistant",
          timestamp: createdIso,
          content: [{ type: "thinking", thinking, providerType: "grok-reasoning-summary", providerRaw: raw }],
          provenance: { harness: "grok", sourcePath, rawIndex },
          providerRaw: raw,
        });
        break;
      }
      case "assistant": {
        const blocks: UniversalContentBlock[] = [];
        const text = str(record.content);
        if (text.trim()) blocks.push({ type: "text", text });
        for (const call of grokToolCalls(record.tool_calls)) {
          pendingCalls.set(call.id, call.name);
          blocks.push({ type: "tool_use", toolCallId: call.id, name: call.name, input: call.input, providerType: "grok-tool-call", providerRaw: call.providerRaw });
        }
        if (!blocks.length) break;
        messages.push({
          id: grokMessageId(sourcePath, rawIndex),
          role: "assistant",
          timestamp: createdIso,
          content: blocks,
          model: str(record.model_id) || undefined,
          provenance: { harness: "grok", sourcePath, rawIndex },
          providerHints: { reasoningEffort: str(record.reasoning_effort) || undefined },
          providerRaw: record,
        });
        break;
      }
      case "tool_result": {
        const callId = str(record.tool_call_id);
        const content = str(record.content);
        if (!callId && !content) break;
        messages.push({
          id: grokMessageId(sourcePath, rawIndex),
          role: "tool",
          timestamp: createdIso,
          content: [{
            type: "tool_result",
            toolCallId: callId,
            content,
            isError: record.is_error === true,
            providerType: "grok-tool-result",
            providerRaw: record,
          }],
          provenance: { harness: "grok", sourcePath, rawIndex },
          providerHints: { toolName: pendingCalls.get(callId) },
          providerRaw: record,
        });
        break;
      }
      default:
        break;
    }
  }

  return { events, messages, recordCount, contentRecordCount: 0, lastTimestamp: maxTailTimestamp(events) };
}

/** Max timestamp across tail events (ISO strings sort lexicographically). */
function maxTailTimestamp(events: RawTranscriptEvent[]): string | null {
  let max: string | null = null;
  for (const event of events) {
    if (event.timestamp && (!max || event.timestamp > max)) max = event.timestamp;
  }
  return max;
}

/** Cheap listing view of one grok session dir, derived from summary.json alone. */
export interface GrokListingEntry {
  conversationId: string;
  title: string;
  projectPath: string;
  startedAt: string;
  updatedAt: string;
  messageCount: number;
  chatHistoryPath: string;
}

export function readGrokListingEntry(sessionDir: string): GrokListingEntry | null {
  const summary = readGrokSessionSummary(join(sessionDir, "chat_history.jsonl"));
  if (!summary || !str(summary.info?.id)) return null;
  const chatHistoryPath = join(sessionDir, "chat_history.jsonl");
  const sessionId = str(summary.info?.id);
  return {
    conversationId: `grok:${sessionId}`,
    title: str(summary.session_summary) || "Imported Grok conversation",
    projectPath: str(summary.info?.cwd) || decodeGrokProjectPath(sessionDir),
    startedAt: isoOr(str(summary.created_at), new Date().toISOString()),
    updatedAt: isoOr(str(summary.updated_at), str(summary.created_at)),
    messageCount: typeof summary.num_chat_messages === "number" ? summary.num_chat_messages : 0,
    chatHistoryPath,
  };
}
