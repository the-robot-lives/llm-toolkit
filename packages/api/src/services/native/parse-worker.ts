// 〚📁:parse-worker〛 Parse worker entry :: worker_threads off-main parse/hash for the indexer.
// Owns: message protocol for parse-file and parse-tail jobs; tail-slice reads; content-hash
// computation over search messages.
// Works with: native/parse-file.ts (parseHarnessFile), native/tail.ts (splitCompleteLines,
// parseTailRecords), native/parse-pool.ts (caller side of the protocol).
// Invariants: workers never touch better-sqlite3 or the live DB — they return plain
// serializable results and the main thread does every DB write. grok encrypted_content is
// never indexed or persisted by the underlying importers; this worker adds no persistence.
// Any thrown error is reported as { ok: false } so the pool caller can fall back to the
// main-thread path — a failed worker job never loses a file.

import { createHash } from "node:crypto";
import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import { parentPort } from "node:worker_threads";
import type { AgentHarness } from "@llm-toolkit/shared";
import { parseHarnessFile, type ParsedConversation } from "./parse-file.ts";
import { parseTailRecords, splitCompleteLines } from "./tail.ts";

export interface ParseFileJob {
  kind: "parse-file";
  harness: AgentHarness;
  filePath: string;
}

export interface ParseTailJob {
  kind: "parse-tail";
  harness: AgentHarness;
  filePath: string;
  byteOffset: number;
  /** Refuse tails beyond this many bytes (mirrors indexer MAX_TAIL_BYTES guard). */
  maxBytes: number;
  baseRecordIndex: number;
  baseContentIndex: number;
}

export type ParseJob = ParseFileJob | ParseTailJob;

export interface WorkerParseFileResult {
  parsed: ParsedConversation | null;
  /** sha256 over search-message contents (null when no messages), matching the main-thread formula. */
  contentHash: string | null;
}

export interface WorkerTailResult {
  events: ParsedConversation["rawEvents"];
  messages: ParsedConversation["universalMessages"];
  /** Classified records consumed in the tail (caller adds its resume-count base). */
  recordCount: number;
  /** user/assistant records consumed (caller adds its resume-count base). */
  contentRecordCount: number;
  lastTimestamp: string | null;
  title?: string;
  /** Resume offset: end of the last complete line (same formula as the main path). */
  newOffset: number;
}

export type WorkerResponse =
  | { id: number; ok: true; kind: "parse-file"; result: WorkerParseFileResult }
  | { id: number; ok: true; kind: "parse-tail"; outcome: "result"; result: WorkerTailResult }
  | { id: number; ok: true; kind: "parse-tail"; outcome: "fallback" }
  | { id: number; ok: false; kind: ParseJob["kind"]; error: string };

function contentHashOfMessages(messages: ParsedConversation["messages"]): string | null {
  if (messages.length === 0) return null;
  return createHash("sha256").update(messages.map((m) => m.content).join("\u0000")).digest("hex");
}

function runParseFileJob(job: ParseFileJob): WorkerParseFileResult {
  const parsed = parseHarnessFile(job.harness, job.filePath);
  return { parsed, contentHash: parsed ? contentHashOfMessages(parsed.messages) : null };
}

function runParseTailJob(job: ParseTailJob): WorkerTailResult | { fallback: true } {
  const fd = openSync(job.filePath, "r");
  try {
    const stat = fstatSync(fd);
    const want = stat.size - job.byteOffset;
    if (want <= 0) {
      return { events: [], messages: [], recordCount: 0, contentRecordCount: 0, lastTimestamp: null, newOffset: job.byteOffset };
    }
    if (want > job.maxBytes) return { fallback: true };
    const buffer = Buffer.alloc(want);
    const read = readSync(fd, buffer, 0, want, job.byteOffset);
    const { lines, newOffset } = splitCompleteLines(buffer.subarray(0, read), job.byteOffset);
    if (lines.length === 0) {
      return { events: [], messages: [], recordCount: 0, contentRecordCount: 0, lastTimestamp: null, newOffset };
    }
    const tail = parseTailRecords(job.harness, lines, job.filePath, job.baseRecordIndex, job.baseContentIndex);
    if (!tail) return { fallback: true };
    return {
      events: tail.events,
      messages: tail.messages,
      recordCount: tail.recordCount,
      contentRecordCount: tail.contentRecordCount,
      lastTimestamp: tail.lastTimestamp,
      title: tail.title,
      newOffset,
    };
  } finally {
    closeSync(fd);
  }
}

if (parentPort) {
  parentPort.on("message", (job: ParseJob & { id: number }) => {
    try {
      if (job.kind === "parse-file") {
        const result = runParseFileJob(job);
        parentPort!.postMessage({ id: job.id, ok: true, kind: "parse-file", result } satisfies WorkerResponse);
      } else {
        const out = runParseTailJob(job);
        if ("fallback" in out) {
          parentPort!.postMessage({ id: job.id, ok: true, kind: "parse-tail", outcome: "fallback" } satisfies WorkerResponse);
        } else {
          parentPort!.postMessage({ id: job.id, ok: true, kind: "parse-tail", outcome: "result", result: out } satisfies WorkerResponse);
        }
      }
    } catch (err) {
      parentPort!.postMessage({ id: job.id, ok: false, kind: job.kind, error: err instanceof Error ? err.message : String(err) } satisfies WorkerResponse);
    }
  });
}
