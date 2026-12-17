// 〚📁:parse-file-dispatch〛 Per-harness full-file parse dispatch :: one implementation shared by
// the main thread (fallback path) and the parse worker (worker_threads off-main path).
// Owns: parseHarnessFile dispatch (claude/codex/gemini/grok/agy/pending), search-message
// flattening (universalToSearchMessage), codex session_index title lookup, claude
// encoded-project-path decoding.
// Works with: indexer.ts (fallback path, tryIndexTail, listing/scan), native/parse-worker.ts.
// Invariants: worker and main thread share this one implementation, so parse results never
// depend on which thread ran it; ids are deterministic and must remain stable for
// tail-resume bookkeeping.

import { importGeminiConversation } from "./gemini.ts";
import { importGrokConversation } from "./grok.ts";
import { importAgyConversation } from "./agy.ts";
import { importClaudeConversation } from "./claude.ts";
import { importCodexConversation } from "./codex.ts";

import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type {
  AgentHarness,
  RawTranscriptEvent,
  UniversalContentBlock,
  UniversalMessage,
} from "@llm-toolkit/shared";

export interface ParsedMessage {
  role: string;
  content: string;
  timestamp: string;
}

export interface ParsedConversation {
  id?: string;
  projectPath?: string;
  startedAt: string;
  updatedAt: string;
  title?: string;
  messages: ParsedMessage[];
  universalMessages: UniversalMessage[];
  rawEvents: RawTranscriptEvent[];
  providerMetadata?: Record<string, unknown>;
}

const PENDING_HARNESSES = new Set<AgentHarness>(["opencode", "aider", "other"]);

/** Pending harnesses stub their parse (warn + null) and never touch the worker pool. */
export function isPendingHarness(harness: AgentHarness): boolean {
  return PENDING_HARNESSES.has(harness);
}

export function parseHarnessFile(harness: AgentHarness, filePath: string): ParsedConversation | null {
  switch (harness) {
    case "claude":
      return parseClaudeFile(filePath);
    case "codex":
      return parseCodexFile(filePath);
    case "gemini": {
      const thread = importGeminiConversation(readFileSync(filePath, "utf-8"), filePath);
      return { startedAt: thread.startedAt, updatedAt: thread.updatedAt, projectPath: thread.projectPath, title: thread.title, messages: thread.messages.map(universalToSearchMessage), universalMessages: thread.messages, rawEvents: thread.rawEvents ?? [], providerMetadata: thread.providerMetadata };
    }
    case "grok": {
      const thread = importGrokConversation(readFileSync(filePath, "utf-8"), filePath);
      return { startedAt: thread.startedAt, updatedAt: thread.updatedAt, projectPath: thread.projectPath, title: thread.title, id: thread.id, messages: thread.messages.map(universalToSearchMessage), universalMessages: thread.messages, rawEvents: thread.rawEvents ?? [], providerMetadata: thread.providerMetadata };
    }
    case "agy":
      return parseAgyFile(filePath);
    case "opencode":
    case "aider":
    case "other":
      return parsePendingHarnessFile(harness, filePath);
  }
}

function parseAgyFile(filePath: string): ParsedConversation | null {
  const thread = importAgyConversation(filePath);
  return {
    id: thread.id,
    startedAt: thread.startedAt,
    updatedAt: thread.updatedAt,
    projectPath: thread.projectPath,
    title: thread.title,
    messages: thread.messages.map(universalToSearchMessage),
    universalMessages: thread.messages,
    rawEvents: thread.rawEvents ?? [],
    providerMetadata: thread.providerMetadata,
  };
}

function parsePendingHarnessFile(harness: AgentHarness, _filePath: string): ParsedConversation | null {
  // TODO(agent-watch-dog): validate real transcripts before implementing this
  // importer. Gemini, OpenCode, Aider, and user-defined "other" sources should
  // preserve raw provider events and normalize into UniversalMessage records
  // only after sample transcript formats are captured.
  console.warn(`${harness} transcript import is stubbed until real transcript samples are available`);
  return null;
}

function parseClaudeFile(filePath: string): ParsedConversation | null {
  const thread = importClaudeConversation(readFileSync(filePath, "utf-8"), filePath);
  return {
    startedAt: thread.startedAt, updatedAt: thread.updatedAt, projectPath: thread.projectPath || decodeProjectPath(dirname(filePath)), title: thread.title,
    messages: thread.messages.map(universalToSearchMessage), universalMessages: thread.messages, rawEvents: thread.rawEvents ?? [], providerMetadata: thread.providerMetadata,
  };
}

function parseCodexFile(filePath: string): ParsedConversation | null {
  // Indexing is a cheap physical-file view. Format/clone uses readCodexConversation
  // to materialize referenced/paginated visible history before exporting it.
  const thread = importCodexConversation(readFileSync(filePath, "utf-8"), filePath);
  const sessionId = typeof thread.providerMetadata?.sessionId === "string" ? thread.providerMetadata.sessionId : thread.id.replace(/^codex:/, "");
  return {
    id: `codex:${sessionId}`, startedAt: thread.startedAt, updatedAt: thread.updatedAt, projectPath: thread.projectPath,
    title: loadCodexTitle(filePath, sessionId) ?? thread.title,
    messages: thread.messages.map(universalToSearchMessage), universalMessages: thread.messages, rawEvents: thread.rawEvents ?? [], providerMetadata: thread.providerMetadata,
  };
}

export function universalToSearchMessage(message: UniversalMessage): ParsedMessage {
  return {
    role: message.role,
    content: universalContentToText(message.content),
    timestamp: message.timestamp,
  };
}

function universalContentToText(blocks: UniversalContentBlock[]): string {
  return blocks
    .map((block) => {
      switch (block.type) {
        case "text":
          return block.text;
        case "thinking":
          return block.thinking;
        case "tool_use":
          return JSON.stringify({ tool_use: block.name, input: block.input });
        case "tool_result":
          return typeof block.content === "string" ? block.content : universalContentToText(block.content);
        case "audio":
          return block.transcript ?? "";
        case "document":
          return block.text ?? "";
        default:
          return "";
      }
    })
    .filter(Boolean)
    .join("\n");
}

function loadCodexTitle(filePath: string, sessionId: string): string | null {
  const root = findCodexRoot(filePath);
  if (!root) return null;
  const indexPath = join(root, "session_index.jsonl");
  if (!existsSync(indexPath)) return null;
  try {
    for (const line of readFileSync(indexPath, "utf-8").split("\n")) {
      if (!line.trim()) continue;
      const row = JSON.parse(line) as { id?: string; thread_name?: string };
      if (row.id === sessionId && row.thread_name) return row.thread_name;
    }
  } catch {
    return null;
  }
  return null;
}

function findCodexRoot(filePath: string): string | null {
  let current = dirname(filePath);
  while (current && current !== dirname(current)) {
    if (basename(current) === ".codex") return current;
    current = dirname(current);
  }
  return null;
}

/**
 * Decode a Claude Code encoded directory name back to a real filesystem path.
 *
 * Claude Code encodes /Users/foo/noizu-infra as -Users-foo-noizu-infra,
 * which is ambiguous: -noizu-infra could mean /noizu/infra or /noizu-infra.
 *
 * Resolution: greedy left-to-right, preferring hyphenated directory names
 * (literal hyphens) over nested directories at each step. Falls back to
 * treating hyphens as path separators when neither exists.
 */
export function decodeProjectPath(dirPath: string): string {
  const dirName = basename(dirPath);
  if (!dirName.startsWith("-")) return dirName;

  const segments = dirName.slice(1).split("-");
  if (segments.length === 0) return "/";

  return resolveEncodedSegments(segments);
}

function resolveEncodedSegments(segments: string[]): string {
  let resolved = "/";
  let i = 0;

  while (i < segments.length) {
    let matched = false;
    for (let end = segments.length; end > i + 1; end--) {
      const candidate = segments.slice(i, end).join("-");
      const candidatePath = join(resolved, candidate);
      if (existsSync(candidatePath)) {
        resolved = candidatePath;
        i = end;
        matched = true;
        break;
      }
    }

    if (!matched) {
      resolved = join(resolved, segments[i]);
      i++;
    }
  }

  return resolved;
}

export { resolveEncodedSegments };
