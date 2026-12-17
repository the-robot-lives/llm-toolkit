// 〚📁:tail-resume〛 Tail-resume shared helpers :: complete-line splitting + per-harness tail dispatch.
// Owns: byte-accurate JSONL tail splitting, tail-record dispatch for append-only harnesses.
// Works with: indexer.ts (tryIndexTail/recordResumeState), native/{claude,codex,grok}.ts tail importers.
// Invariants: a tail parse returning null means "fall back to full reparse"; offsets only advance
// past newline-terminated lines so a torn trailing write is never indexed twice.

import type { AgentHarness, RawTranscriptEvent, UniversalMessage } from "@llm-toolkit/shared";
import { importClaudeTailRecords } from "./claude.ts";
import { importCodexTailRecords } from "./codex.ts";
import { importGrokTailRecords } from "./grok.ts";

/** Harnesses whose transcript files are append-only JSONL and therefore tail-resumable. */
const TAIL_RESUME_HARNESSES = new Set<AgentHarness>(["claude", "codex", "grok"]);

export function isTailResumeHarness(harness: AgentHarness): boolean {
  return TAIL_RESUME_HARNESSES.has(harness);
}

/** Incremental parse output for the records found in a tail read. */
export interface TailParseResult {
  events: RawTranscriptEvent[];
  messages: UniversalMessage[];
  /** Classified records consumed (raw-event index base for the next tail read). */
  recordCount: number;
  /** user/assistant records consumed (claude message-ordinal base for the next tail read). */
  contentRecordCount: number;
  /** Max record timestamp seen (ISO), or null when no record carried one. */
  lastTimestamp: string | null;
  /** Title override observed in the tail (claude custom-title/ai-title records). */
  title?: string;
}

/**
 * Split a tail buffer into complete newline-terminated lines. A trailing
 * partial line (writer mid-write) is excluded and newOffset stops at its
 * start, so the next resume re-reads it once it is complete.
 */
export function splitCompleteLines(buffer: Buffer, startOffset: number): { lines: string[]; newOffset: number } {
  const lines: string[] = [];
  let lineStart = 0;
  for (let i = 0; i < buffer.length; i++) {
    if (buffer[i] === 0x0a) {
      lines.push(buffer.subarray(lineStart, i).toString("utf-8"));
      lineStart = i + 1;
    }
  }
  return { lines, newOffset: startOffset + lineStart };
}

/**
 * Shared line classifier used by resume-state bookkeeping. Matches how the
 * claude/codex/grok importers count records: non-empty line that parses as a
 * JSON object. (grok skips unparseable lines; claude/codex are strict.)
 */
export function classifyJsonlLine(line: string): boolean {
  if (!line.trim()) return false;
  try {
    const value: unknown = JSON.parse(line);
    return value !== null && typeof value === "object" && !Array.isArray(value);
  } catch {
    return false;
  }
}

/** Per-record type guard used by the claude tail importer via its own module; exposed for resume counts. */
export function isContentRecordType(line: string): boolean {
  try {
    const value: unknown = JSON.parse(line);
    if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
    const type = (value as Record<string, unknown>).type;
    return type === "user" || type === "assistant";
  } catch {
    return false;
  }
}

/**
 * Dispatch a batch of complete tail lines to the harness-specific incremental
 * importer. Returns null when a strict harness (claude/codex) hits a line it
 * cannot parse — the caller must fall back to a full reparse. grok is
 * deliberately tolerant (torn writes are expected in its logs) and never
 * returns null.
 */
export function parseTailRecords(
  harness: AgentHarness,
  lines: string[],
  sourcePath: string,
  baseRecordIndex: number,
  baseContentIndex: number,
): TailParseResult | null {
  switch (harness) {
    case "claude":
      return importClaudeTailRecords(lines, sourcePath, baseRecordIndex, baseContentIndex);
    case "codex":
      return importCodexTailRecords(lines, sourcePath, baseRecordIndex, baseContentIndex);
    case "grok":
      return importGrokTailRecords(lines, sourcePath, baseRecordIndex, baseContentIndex);
    default:
      return null;
  }
}
