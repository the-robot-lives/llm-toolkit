import { importGeminiConversation } from "./native/gemini.ts";
import { decodeGrokProjectPath, importGrokConversation, readGrokListingEntry } from "./native/grok.ts";
import { importAgyConversation, readAgyListings } from "./native/agy.ts";
import { importClaudeConversation } from "./native/claude.ts";
import { importCodexConversation } from "./native/codex.ts";
import { classifyJsonlLine, isContentRecordType, isTailResumeHarness, parseTailRecords, splitCompleteLines } from "./native/tail.ts";
// 〚📁:4b2c3249-a37a-5486-a806-6fc7634583f1〛 IndexerService :: JSONL scan to raw/universal/flat layers + two-tier LLM enrichment.

import { createHash } from "node:crypto";
import { closeSync, existsSync, fstatSync, openSync, readSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import {
  extractTextContent,
  isAssistantMessage,
  isCustomTitle,
  isUserMessage,
  parseJsonlFile,
  type AssistantMessage,
  type BaseRecord,
  type CustomTitleRecord,
  type UserMessage,
} from "@llm-toolkit/shared";
import type {
  AgentHarness,
  IndexSource,
  RawTranscriptEvent,
  UniversalContentBlock,
  UniversalMessage,
  UniversalRole,
} from "@llm-toolkit/shared";
import { StorageService, type ConversationWorkItem, type StoredMessage } from "./storage.ts";
import type { EmbeddingService } from "./embeddings.ts";
import type { LlmService } from "./llm.ts";

const WORK_EXTRACTION_MESSAGE_BATCH_SIZE = 6;
const WORK_EXTRACTION_MAX_MESSAGE_CHARS = 1800;
const WORK_EXTRACTION_MAX_BATCH_CHARS = 12_000;
/** EWMA smoothing factor for progress ratePerSec (0.3 = new sample is 30% of the estimate). */
const RATE_EWMA_ALPHA = 0.3;

export interface IndexProgress {
  phase: "idle" | "listing" | "scan" | "describe" | "work-items" | "embed" | "done";
  current: number;
  total: number;
  currentFile?: string;
  llm?: string;
  /** Wall-clock start of the current index run (ms epoch); cleared on idle. */
  startedAtMs?: number;
  /** Wall-clock start of the current phase within the run (ms epoch). */
  phaseStartedAtMs?: number;
  /** EWMA of items/sec within the current phase. */
  ratePerSec?: number;
}

export interface IndexAllOptions {
  useLocalLlm?: boolean;
  deepWindowDays?: number;
  force?: boolean;
}

interface PendingConversation {
  conversationId: string;
  harness: AgentHarness;
  sourcePath: string;
  messages: StoredMessage[];
  updatedAt: string;
  description?: string;
}

interface ParsedMessage {
  role: string;
  content: string;
  timestamp: string;
}

interface ParsedConversation {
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

interface CodexRecord {
  timestamp?: string;
  type?: string;
  payload?: {
    id?: string;
    cwd?: string;
    type?: string;
    role?: string;
    content?: unknown;
  };
}

interface WorkExtractionMessage {
  index: number;
  role: string;
  timestamp: string;
  content: string;
}

interface ParsedWorkItem {
  kind: string;
  title: string;
  description: string;
  evidence: string | null;
  startIndex: number;
  endIndex: number;
  confidence: number;
}

export class IndexerService {
  private storage: StorageService;
  private embeddings: EmbeddingService | null;
  private llm: LlmService | null;
  private indexSources: IndexSource[];
  private watcher: unknown = null;
  private debounceTimers: Map<string, ReturnType<typeof setTimeout>> = new Map();
  private debounceMs = 2000;
  private doneTimer: ReturnType<typeof setTimeout> | null = null;
  private fileModTimes = new Map<string, number>();
  private _progress: IndexProgress = { phase: "idle", current: 0, total: 0 };
  // Progress timing/rate state — managed exclusively by setProgress().
  private rateSample: { current: number; atMs: number } | null = null;
  private phaseAccum: Record<string, number> = {};
  private lastRunDurations: Record<string, number> = {};
  private indexingDefaults = { preferLocal: true, deepWindowDays: 14 };

  constructor(storage: StorageService, indexSources: Array<string | IndexSource> = [], embeddings?: EmbeddingService, llm?: LlmService, options?: { debounceMs?: number }) {
    this.storage = storage;
    this.embeddings = embeddings ?? null;
    this.llm = llm ?? null;
    this.indexSources = normalizeIndexSources(indexSources);
    this.debounceMs = options?.debounceMs ?? 2000;
  }

  getSources(): IndexSource[] { return this.indexSources.map((source) => ({ ...source })); }

  get progress(): IndexProgress {
    return { ...this._progress };
  }

  /** Per-phase wall-clock ms for the last completed run (empty until a run reaches done). */
  get durations(): Record<string, number> {
    return { ...this.lastRunDurations };
  }

  /**
   * Single mutation point for progress. Partial replaces the previous payload
   * (matching the old direct-assignment semantics), then timing metadata is
   * layered on:
   *  - run start (idle/done → a working phase): stamps startedAtMs, resets rate
   *  - phase change: banks the previous phase's elapsed ms, resets rate
   *  - same phase: EWMA-updates ratePerSec from delta-current/delta-t
   *  - idle: clears all timing metadata
   */
  private setProgress(partial: IndexProgress): void {
    const now = Date.now();
    const prev = this._progress;
    const working = partial.phase !== "idle" && partial.phase !== "done";
    const runStart = working && (prev.phase === "idle" || prev.phase === "done");
    let startedAtMs = prev.startedAtMs;
    let phaseStartedAtMs = prev.phaseStartedAtMs;
    let ratePerSec = prev.ratePerSec;

    if (runStart) {
      startedAtMs = now;
      phaseStartedAtMs = now;
      ratePerSec = undefined;
      this.rateSample = { current: partial.current, atMs: now };
      this.phaseAccum = {};
    } else if (prev.phase !== partial.phase) {
      if (phaseStartedAtMs !== undefined) {
        const key = prev.phase;
        this.phaseAccum[key] = (this.phaseAccum[key] ?? 0) + (now - phaseStartedAtMs);
        phaseStartedAtMs = now;
      }
      ratePerSec = undefined;
      this.rateSample = { current: partial.current, atMs: now };
      if (partial.phase === "done") this.lastRunDurations = { ...this.phaseAccum };
    } else {
      const sample = this.rateSample;
      if (sample) {
        const dt = now - sample.atMs;
        const dCurrent = partial.current - sample.current;
        if (dt > 0 && dCurrent > 0) {
          const inst = dCurrent / (dt / 1000);
          ratePerSec = ratePerSec === undefined ? inst : RATE_EWMA_ALPHA * inst + (1 - RATE_EWMA_ALPHA) * ratePerSec;
        }
      }
      this.rateSample = { current: partial.current, atMs: now };
    }

    if (partial.phase === "idle") {
      startedAtMs = undefined;
      phaseStartedAtMs = undefined;
      ratePerSec = undefined;
      this.rateSample = null;
    }

    this._progress = { ...partial, startedAtMs, phaseStartedAtMs, ratePerSec };
  }

  setIndexingDefaults(defaults: { preferLocal?: boolean; deepWindowDays?: number }): void {
    if (defaults.preferLocal !== undefined) this.indexingDefaults.preferLocal = defaults.preferLocal;
    if (defaults.deepWindowDays !== undefined) this.indexingDefaults.deepWindowDays = defaults.deepWindowDays;
  }

  async indexAll(options: IndexAllOptions = {}): Promise<{ indexed: number; errors: number; skipped: number }> {
    const force = options.force ?? false;
    // Re-entry during a pending done→idle transition resets cleanly.
    if (this.doneTimer) {
      clearTimeout(this.doneTimer);
      this.doneTimer = null;
    }
    const deepWindowDays = options.deepWindowDays ?? this.indexingDefaults.deepWindowDays;
    const useLocal = options.useLocalLlm ?? this.indexingDefaults.preferLocal;

    this.storage.setIndexStatus("indexing");
    this.setProgress({ phase: "listing", current: 0, total: 0 });
    await this.runListingPass();

    const allFiles: Array<{ source: IndexSource; filePath: string }> = [];
    for (const source of this.indexSources) {
      allFiles.push(...findSourceFiles(source).map((filePath) => ({ source, filePath })));
    }

    this.setProgress({ phase: "scan", current: 0, total: allFiles.length });
    let indexed = 0;
    let errors = 0;
    let skipped = 0;
    const pending: PendingConversation[] = [];

    for (let i = 0; i < allFiles.length; i++) {
      const { source, filePath } = allFiles[i];
      this.setProgress({ phase: "scan", current: i + 1, total: allFiles.length, currentFile: basename(filePath) });
      try {
        const mtime = statSync(filePath).mtimeMs;
        const prevMtime = this.fileModTimes.get(filePath);
        if (prevMtime && prevMtime >= mtime && !force) {
          skipped++;
          continue;
        }
        await this.indexFile(filePath, source, { force, collect: pending });
        this.fileModTimes.set(filePath, mtime);
        indexed++;
      } catch (e) {
        errors++;
        console.error(`Failed to index ${filePath}:`, e instanceof Error ? e.message : e);
      }
    }

    await this.runDescribePass(pending, useLocal, force);
    await this.runWorkItemsPass(pending, deepWindowDays, force);
    // Emit "done" so polling clients observe it once, then settle to "idle".
    this.setProgress({ phase: "done", current: 0, total: 0 });
    this.doneTimer = setTimeout(() => {
      this.doneTimer = null;
      this.setProgress({ phase: "idle", current: 0, total: 0 });
      this.storage.setIndexStatus("idle");
    }, 2500);
    return { indexed, errors, skipped };
  }

  /**
   * Listing pass (Feature C): cheap per-source walks that upsert listing-tier
   * stub rows so sessions appear immediately, ahead of the full parse. No
   * message bodies are parsed — only mtimes, small file samples, and listing
   * databases. Files already present with the same (source_path, mtime, size)
   * are skipped entirely.
   */
  private async runListingPass(): Promise<void> {
    const listable = this.indexSources.filter((source) =>
      source.harness === "claude" || source.harness === "codex" || source.harness === "grok" || source.harness === "agy"
    );
    this.setProgress({ phase: "listing", current: 0, total: listable.length });
    let done = 0;
    for (const source of listable) {
      this.setProgress({ phase: "listing", current: ++done, total: listable.length, currentFile: basename(source.path) });
      try {
        if (source.harness === "grok") await this.listGrokSource(source);
        else if (source.harness === "agy") await this.listAgySource(source);
        else await this.listCheapJsonlSource(source);
      } catch (err) {
        console.warn(`Listing pass skipped ${source.path}:`, err instanceof Error ? err.message : err);
      }
    }
  }

  private async listGrokSource(source: IndexSource): Promise<void> {
    let sessionDirs: string[];
    try {
      sessionDirs = readdirSync(source.path, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => join(source.path, entry.name));
    } catch {
      return; // Missing/unreadable ~/.grok/sessions — nothing to list.
    }
    for (const sessionDir of sessionDirs) {
      const entry = readGrokListingEntry(sessionDir);
      if (!entry) continue;
      let mtimeMs: number | null = null;
      let size: number | null = null;
      try {
        const stat = statSync(entry.chatHistoryPath);
        mtimeMs = Math.round(stat.mtimeMs);
        size = stat.size;
      } catch {
        // chat_history.jsonl missing; list from summary.json alone.
      }
      if (mtimeMs !== null && size !== null && await this.storage.hasConversationForSource(entry.chatHistoryPath, mtimeMs, size)) continue;
      await this.storage.upsertConversation({
        id: entry.conversationId,
        harness: "grok",
        projectPath: entry.projectPath,
        startedAt: entry.startedAt,
        updatedAt: entry.updatedAt,
        messageCount: entry.messageCount,
        title: entry.title,
        sourcePath: entry.chatHistoryPath,
        enrichment: "listing",
        sourceMtime: mtimeMs,
        sourceSize: size,
      });
    }
  }

  private async listAgySource(source: IndexSource): Promise<void> {
    for (const entry of readAgyListings(source.path)) {
      let mtimeMs: number | null = null;
      let size: number | null = null;
      try {
        const stat = statSync(entry.conversationDbPath);
        mtimeMs = Math.round(stat.mtimeMs);
        size = stat.size;
      } catch {
        // Conversation db missing; list from conversation_summaries alone.
      }
      if (mtimeMs !== null && size !== null && await this.storage.hasConversationForSource(entry.conversationDbPath, mtimeMs, size)) continue;
      await this.storage.upsertConversation({
        id: `agy:${entry.conversationId}`,
        harness: "agy",
        projectPath: entry.workspace,
        startedAt: entry.lastModified,
        updatedAt: entry.lastModified,
        messageCount: entry.stepCount,
        title: entry.title,
        summary: entry.preview || undefined,
        sourcePath: entry.conversationDbPath,
        enrichment: "listing",
        sourceMtime: mtimeMs,
        sourceSize: size,
      });
    }
  }

  private async listCheapJsonlSource(source: IndexSource): Promise<void> {
    const files = findJsonlFiles(source.path);
    for (const filePath of files) {
      let mtimeMs: number;
      let size: number;
      try {
        const stat = statSync(filePath);
        mtimeMs = Math.round(stat.mtimeMs);
        size = stat.size;
      } catch {
        continue;
      }
      const prev = this.fileModTimes.get(filePath);
      if ((prev && prev >= mtimeMs) || await this.storage.hasConversationForSource(filePath, mtimeMs, size)) continue;
      const listing = cheapJsonlListing(filePath, source.harness);
      if (!listing) continue;
      await this.storage.upsertConversation({
        id: listingStubId(filePath),
        harness: source.harness,
        projectPath: listing.projectPath,
        startedAt: listing.startedAt,
        updatedAt: listing.updatedAt,
        messageCount: 0,
        title: listing.title,
        sourcePath: filePath,
        enrichment: "listing",
        sourceMtime: mtimeMs,
        sourceSize: size,
      });
    }
  }


  /** Choose an LLM for a pass. Returns null when no usable profile/service. */
  private async llmForPass(preferLocal: boolean): Promise<{ complete: LlmService; label: string } | null> {
    if (!this.llm) return null;
    const localProfile = preferLocal ? this.llm.getDefaultLocalProfile() : null;
    const candidates = localProfile ? [localProfile.id, undefined] : [undefined];
    for (const id of candidates) {
      try {
        const svc = await this.llm.resolveProvider(id);
        const profile = this.llm.getProfile(id);
        return { complete: svc, label: `${profile?.name ?? "default"}:${profile?.model ?? ""}`.replace(/:$/, "") };
      } catch {
        continue;
      }
    }
    return null;
  }

  private async runDescribePass(pending: PendingConversation[], useLocal: boolean, force = false): Promise<void> {
    if (pending.length === 0) return;
    const pass = await this.llmForPass(useLocal);
    if (!pass) {
      this.setProgress({ phase: "describe", current: 0, total: 0, llm: "unavailable — skipped" });
      return;
    }
    this.setProgress({ phase: "describe", current: 0, total: pending.length, llm: pass.label });

    for (let i = 0; i < pending.length; i++) {
      const conv = pending[i];
      this.setProgress({ phase: "describe", current: i + 1, total: pending.length, llm: pass.label, currentFile: basename(conv.sourcePath) });
      try {
        const description = await this.describeConversation(pass.complete, conv);
        if (description) {
          await this.storage.updateConversationMeta(conv.conversationId, { description });
          conv.description = description;
        }
      } catch (err) {
        console.warn(`Describe skipped for ${basename(conv.sourcePath)}: ${err instanceof Error ? err.message : err}`);
      }
    }

    // Embed phase: conversation vectors merge the new description with the message-summary text.
    if (this.embeddings?.ready && this.storage.vecAvailable) {
      for (let i = 0; i < pending.length; i++) {
        const conv = pending[i];
        // Skip conversations the describe pass produced nothing new for
        // (unless force) — the vector would not change meaningfully.
        if (!force && !conv.description) continue;
        this.setProgress({ phase: "embed", current: i + 1, total: pending.length, llm: "embeddings", currentFile: basename(conv.sourcePath) });
        try {
          const summaryText = conv.messages
            .slice(0, 10)
            .map((m) => m.content)
            .join("\n")
            .slice(0, 2000);
          const text = conv.description ? `${summaryText}\n\n${conv.description}` : summaryText;
          const embedding = await this.embeddings.embed(text);
          await this.storage.upsertVector(conv.conversationId, embedding);
        } catch {
          // Non-fatal: skip embedding for this conversation.
        }
      }
    }
  }

  private async describeConversation(llm: LlmService, conv: PendingConversation): Promise<string | null> {
    const excerpt = conv.messages
      .map((m) => `${m.role}: ${m.content}`)
      .join("\n")
      .slice(0, 6000);
    const response = await llm.complete({
      temperature: 0,
      maxTokens: 300,
      messages: [
        {
          role: "system",
          content: [
            "Describe what this agent conversation accomplished in 1-2 sentences.",
            "Focus on the task, domain, and outcome. Plain prose, no preamble.",
            "Return only strict JSON shaped as {\"description\":\"...\"}",
          ].join(" "),
        },
        { role: "user", content: excerpt },
      ],
    });
    const parsed = parseJsonPayload(response.content) as { description?: unknown };
    const description = typeof parsed?.description === "string" ? parsed.description.trim() : "";
    return description ? description.slice(0, 500) : null;
  }

  private async runWorkItemsPass(pending: PendingConversation[], deepWindowDays: number, force: boolean): Promise<void> {
    if (!this.llm || pending.length === 0) return;
    // Gate on the default profile being resolvable (profiles-only setups);
    // fall back to the legacy single-llm availability when none are configured.
    if (!this.llm.getProfile() && !this.llm.available) return;
    const cutoff = Date.now() - deepWindowDays * 24 * 60 * 60 * 1000;
    const deep = pending.filter((conv) => force || new Date(conv.updatedAt).getTime() >= cutoff);
    if (deep.length === 0) return;

    const pass = await this.llmForPass(false); // deep pass uses the DEFAULT (possibly cloud) profile
    if (!pass) {
      this.setProgress({ phase: "work-items", current: 0, total: 0, llm: "unavailable — skipped" });
      return;
    }
    this.setProgress({ phase: "work-items", current: 0, total: deep.length, llm: pass.label });

    for (let i = 0; i < deep.length; i++) {
      const conv = deep[i];
      this.setProgress({ phase: "work-items", current: i + 1, total: deep.length, llm: pass.label, currentFile: basename(conv.sourcePath) });
      try {
        const workItems = await this.extractWorkItemsWith(pass.complete, conv.conversationId, conv.harness, conv.sourcePath, conv.messages);
        await this.storage.replaceConversationWorkItems(conv.conversationId, workItems);
        if (this.embeddings?.ready && this.storage.vecAvailable) {
          this.setProgress({ phase: "embed", current: i + 1, total: deep.length, llm: pass.label });
          for (const item of workItems) {
            const embedding = await this.embeddings.embed(workItemEmbeddingText(item));
            await this.storage.upsertWorkItemVector(item.id, embedding);
          }
        }
      } catch (err) {
        console.warn(`Work-item extraction skipped for ${basename(conv.sourcePath)}: ${err instanceof Error ? err.message : err}`);
      }
    }
  }

  /** Public per-conversation analysis (route: POST /conversations/:id/analyze). Uses the DEFAULT profile. */
  async analyzeConversation(conversationId: string): Promise<{ ok: boolean; items: ConversationWorkItem[] }> {
    const conv = await this.storage.getConversation(conversationId);
    const messages = await this.storage.getMessages(conversationId);
    if (!conv || messages.length === 0) return { ok: false, items: [] };
    const pass = await this.llmForPass(false);
    if (!pass) return { ok: false, items: [] };
    const items = await this.extractWorkItemsWith(pass.complete, conversationId, conv.harness, conv.sourcePath, messages);
    await this.storage.replaceConversationWorkItems(conversationId, items);
    if (this.embeddings?.ready && this.storage.vecAvailable) {
      for (const item of items) {
        const embedding = await this.embeddings.embed(workItemEmbeddingText(item));
        await this.storage.upsertWorkItemVector(item.id, embedding);
      }
    }
    return { ok: true, items };
  }

  async indexFile(filePath: string, source?: IndexSource, opts?: { force?: boolean; collect?: PendingConversation[] }): Promise<void> {
    const resolvedSource = source ?? this.sourceForFile(filePath) ?? { harness: "claude", path: dirname(filePath), format: "jsonl" };
    if (isTailResumeHarness(resolvedSource.harness) && !opts?.force) {
      if (await this.tryIndexTail(filePath, resolvedSource.harness, opts)) return;
    }
    const parsed = parseHarnessFile(resolvedSource.harness, filePath);
    await this.indexParsedFile(parsed, filePath, resolvedSource.harness, opts);
    if (parsed) await this.recordResumeState(filePath, parsed);
  }

  async watch(): Promise<void> {
    try {
      const chokidar = await import("chokidar");
      const watchPaths = this.indexSources.flatMap((source) => {
        if (source.harness === "agy") return [join(source.path, "conversations", "*.db")];
        if (source.harness === "grok") return [join(source.path, "**", "chat_history.jsonl")];
        return [join(source.path, "**/*.jsonl")];
      });
      const watcher = chokidar.watch(
        watchPaths,
        { ignoreInitial: true, awaitWriteFinish: { stabilityThreshold: 1000 } },
      );

      watcher.on("add", (path: string) => this.debouncedIndex(path));
      watcher.on("change", (path: string) => this.debouncedIndex(path));

      this.watcher = watcher;
      console.log("File watcher started");
    } catch (err) {
      console.warn("Failed to start file watcher:", err instanceof Error ? err.message : err);
    }
  }

  async stopWatch(): Promise<void> {
    for (const timer of this.debounceTimers.values()) clearTimeout(timer);
    this.debounceTimers.clear();
    if (this.watcher && typeof (this.watcher as { close: () => Promise<void> }).close === "function") {
      await (this.watcher as { close: () => Promise<void> }).close();
      this.watcher = null;
    }
  }

  getStatus(): { status: string; lastIndexed: string | null; conversationCount: number } {
    return this.storage.getIndexStatus();
  }

  /** Semantic search capability: embedding model loaded AND sqlite-vec extension usable. */
  isSemanticReady(): boolean {
    return this.embeddings?.ready === true && this.storage.vecAvailable;
  }

  /** Listing-tier vs full-tier conversation row counts (delegates to storage). */
  enrichmentTiers(): { listing: number; full: number } {
    return this.storage.getEnrichmentCounts();
  }

  async scanPreview(): Promise<ScanPreview> {
    const projects: ScanProject[] = [];
    let totalFiles = 0;
    let totalNewFiles = 0;

    for (const source of this.indexSources) {
      const dirEntries = new Map<string, string[]>();

      const sourceFiles = findSourceFiles(source);
      for (const filePath of sourceFiles) {
        const dirName = basename(dirname(filePath));
        if (!dirEntries.has(dirName)) dirEntries.set(dirName, []);
        dirEntries.get(dirName)!.push(filePath);
      }

      for (const [dirName, files] of dirEntries) {
        const projectPath = source.harness === "claude"
          ? decodeProjectPath(join(source.path, dirName))
          : source.harness === "grok"
            ? decodeGrokProjectPath(join(source.path, dirName))
            : dirName;
        let newCount = 0;
        for (const f of files) {
          const mtime = statSync(f).mtimeMs;
          const prev = this.fileModTimes.get(f);
          if (!prev || prev < mtime) newCount++;
        }
        projects.push({
          harness: source.harness,
          projectPath,
          encodedDir: dirName,
          fileCount: files.length,
          newOrChanged: newCount,
        });
        totalFiles += files.length;
        totalNewFiles += newCount;
      }
    }

    projects.sort((a, b) => b.fileCount - a.fileCount);

    const embeddingProvider = this.embeddings?.ready ? "local" : "none";
    const estimatedTokens = totalNewFiles * 2000;
    const estimatedCost = embeddingProvider === "local" ? 0 : estimatedTokens * 0.00001;

    return {
      watchPaths: this.indexSources.map((source) => source.path),
      indexSources: this.indexSources,
      projects,
      totalFiles,
      totalNewFiles,
      embeddingProvider,
      estimatedTokens,
      estimatedCost,
    };
  }

  private async indexParsedFile(
    parsed: ParsedConversation | null,
    filePath: string,
    harness: AgentHarness,
    opts?: { force?: boolean; collect?: PendingConversation[] },
  ): Promise<void> {
    if (!parsed || parsed.messages.length === 0) return;

    const conversationId = parsed.id ?? StorageService.generateId(filePath, parsed.startedAt, harness);
    const projectPath = parsed.projectPath ?? decodeProjectPath(dirname(filePath));
    const title = parsed.title ?? generateTitleFromMessages(parsed.messages);

    let sourceMtime: number | null = null;
    let sourceSize: number | null = null;
    try {
      const stat = statSync(filePath);
      sourceMtime = Math.round(stat.mtimeMs);
      sourceSize = stat.size;
    } catch {
      // Source vanished between scan and parse; index what we parsed.
    }

    const messages: StoredMessage[] = parsed.messages.map((message) => ({
      conversationId,
      role: message.role,
      content: message.content,
      timestamp: message.timestamp,
    }));
    const contentHash = createHash("sha256").update(messages.map((m) => m.content).join("\u0000")).digest("hex");

    const existing = await this.storage.getConversation(conversationId);
    const unchanged = !opts?.force && !!existing && existing.contentHash === contentHash;

    await this.storage.upsertConversation({
      id: conversationId,
      harness,
      projectPath,
      startedAt: parsed.startedAt,
      updatedAt: parsed.updatedAt,
      messageCount: parsed.messages.length,
      title,
      tags: existing?.tags,
      status: existing?.status,
      sourcePath: filePath,
      enrichment: "full",
      sourceMtime,
      sourceSize,
    });
    // The full parse established the real conversation id; drop any listing-tier
    // stub rows recorded for the same source file under a different id.
    await this.storage.deleteListingStubsForSource(filePath, conversationId);
    await this.storage.setContentIndexMeta(conversationId, { contentHash });

    if (unchanged) return;

    await this.storage.insertMessages(conversationId, messages);
    await this.storage.insertUniversalMessages(conversationId, parsed.universalMessages);
    await this.storage.insertRawTranscriptEvents(conversationId, parsed.rawEvents);
    await this.storage.setContentIndexMeta(conversationId, { indexedAt: Date.now() });

    if (opts?.collect) {
      // Two-tier pipeline: defer LLM passes to indexAll phases.
      opts.collect.push({ conversationId, harness, sourcePath: filePath, messages, updatedAt: parsed.updatedAt });
      return;
    }

    // Watcher / single-file path: legacy immediate work-item extraction + embedding.
    await this.indexWorkItems(conversationId, harness, filePath, messages);

    if (this.embeddings?.ready && this.storage.vecAvailable) {
      try {
        const summaryText = messages
          .slice(0, 10)
          .map((m) => m.content)
          .join("\n")
          .slice(0, 2000);
        const embedding = await this.embeddings.embed(summaryText);
        await this.storage.upsertVector(conversationId, embedding);
      } catch {
        // Non-fatal: skip embedding for this conversation.
      }
    }
  }

  private async indexWorkItems(conversationId: string, harness: AgentHarness, sourcePath: string, messages: StoredMessage[]): Promise<void> {
    if (!this.llm?.available) return;

    try {
      const workItems = await this.extractWorkItemsWith(this.llm, conversationId, harness, sourcePath, messages);
      await this.storage.replaceConversationWorkItems(conversationId, workItems);

      if (!this.embeddings?.ready || !this.storage.vecAvailable) return;
      for (const item of workItems) {
        const embedding = await this.embeddings.embed(workItemEmbeddingText(item));
        await this.storage.upsertWorkItemVector(item.id, embedding);
      }
    } catch (err) {
      console.warn(`Work-item extraction skipped for ${basename(sourcePath)}: ${err instanceof Error ? err.message : err}`);
    }
  }

  private async extractWorkItemsWith(llm: LlmService, conversationId: string, harness: AgentHarness, sourcePath: string, messages: StoredMessage[]): Promise<ConversationWorkItem[]> {
    const batches = chunkMessagesForWorkExtraction(messages);
    const extracted: ParsedWorkItem[] = [];

    for (const batch of batches) {
      try {
        const response = await llm.complete({
          temperature: 0,
          maxTokens: 900,
          messages: [
            {
              role: "system",
              content: [
                "Extract concise semantic search entries from agent conversation slices.",
                "Identify concrete work performed, debugging processes, implementation tasks, decisions, artifacts, and outcomes.",
                "The slice is independent; do not rely on prior context.",
                "Return only strict JSON shaped as {\"items\":[{\"kind\":\"task|process|decision|artifact|issue\",\"title\":\"...\",\"description\":\"...\",\"evidence\":\"...\",\"startIndex\":0,\"endIndex\":1,\"confidence\":0.0}]}",
                "Use the provided message indexes. Prefer 1-4 high-signal items. Return an empty items array if the slice has no useful work signal.",
              ].join(" "),
            },
            {
              role: "user",
              content: formatWorkExtractionBatch(sourcePath, batch),
            },
          ],
        });

        extracted.push(...parseWorkItemsResponse(response.content, batch[0].index, batch[batch.length - 1].index));
      } catch (err) {
        console.warn(`Work-item batch skipped for ${basename(sourcePath)}: ${err instanceof Error ? err.message : err}`);
      }
    }

    const now = new Date().toISOString();
    return dedupeWorkItems(extracted).map((item, index) => ({
      id: workItemId(harness, sourcePath, index, item),
      conversationId,
      kind: item.kind,
      title: item.title,
      description: item.description,
      evidence: item.evidence,
      startIndex: item.startIndex,
      endIndex: item.endIndex,
      confidence: item.confidence,
      createdAt: now,
    }));
  }

  /** Tail reads beyond this many bytes fall back to a full reparse. */
  private static MAX_TAIL_BYTES = 64 * 1024 * 1024;

  /**
   * Attempt an insert-only tail append for an append-only harness transcript.
   * Returns true when the incremental path handled the file; false falls through
   * to a full reparse (no resume row, identity change, truncation, strict-harness
   * parse failure, oversized tail, or missing conversation row).
   */
  private async tryIndexTail(filePath: string, harness: AgentHarness, opts?: { collect?: PendingConversation[] }): Promise<boolean> {
    try {
      const resume = await this.storage.getSourceResume(filePath);
      if (!resume) return false;
      const stat = statSync(filePath);
      if (stat.ino !== resume.inode || stat.dev !== resume.device) {
        await this.storage.deleteSourceResume(filePath);
        return false;
      }
      if (stat.size < resume.byteOffset) {
        await this.storage.deleteSourceResume(filePath);
        return false;
      }
      if (stat.size === resume.byteOffset) return true;
      if (stat.size - resume.byteOffset > IndexerService.MAX_TAIL_BYTES) {
        await this.storage.deleteSourceResume(filePath);
        return false;
      }
      const buffer = Buffer.alloc(stat.size - resume.byteOffset);
      const fd = openSync(filePath, "r");
      try {
        readSync(fd, buffer, 0, buffer.length, resume.byteOffset);
      } finally {
        closeSync(fd);
      }
      const { lines, newOffset } = splitCompleteLines(buffer, resume.byteOffset);
      if (lines.length === 0) return true;
      const tail = parseTailRecords(harness, lines, filePath, resume.recordCount, resume.contentRecordCount);
      if (!tail) {
        await this.storage.deleteSourceResume(filePath);
        return false;
      }
      const conversation = await this.storage.getConversationBySourcePath(filePath);
      if (!conversation) {
        await this.storage.deleteSourceResume(filePath);
        return false;
      }
      const existing = await this.storage.getMessages(conversation.id);
      const newSearchMessages = tail.messages.map(universalToSearchMessage).map((m) => ({
        conversationId: conversation.id,
        role: m.role,
        content: m.content,
        timestamp: m.timestamp,
      }));
      const contentHash = createHash("sha256")
        .update([...existing, ...newSearchMessages].map((m) => m.content).join("\u0000"))
        .digest("hex");
      const updatedAt = [conversation.updatedAt.toISOString(), tail.lastTimestamp].filter(Boolean).sort().pop()!;
      await this.storage.applyTailAppend({
        conversation: {
          id: conversation.id,
          harness,
          projectPath: conversation.projectPath,
          startedAt: conversation.startedAt.toISOString(),
          updatedAt,
          messageCount: existing.length + newSearchMessages.length,
          title: tail.title ?? conversation.title,
          tags: conversation.tags,
          status: conversation.status,
          sourcePath: filePath,
          enrichment: conversation.enrichment,
          sourceMtime: Math.round(stat.mtimeMs),
          sourceSize: stat.size,
        },
        messages: newSearchMessages,
        universalMessages: tail.messages,
        events: tail.events,
        contentHash,
        resume: {
          byteOffset: newOffset,
          inode: stat.ino,
          device: stat.dev,
          recordCount: resume.recordCount + tail.recordCount,
          contentRecordCount: resume.contentRecordCount + tail.contentRecordCount,
        },
      });
      if (opts?.collect) {
        opts.collect.push({
          conversationId: conversation.id,
          harness,
          sourcePath: filePath,
          messages: [...existing, ...newSearchMessages],
          updatedAt,
        });
        return true;
      }
      // Watcher / single-file path: legacy immediate work-item extraction + embedding.
      await this.indexWorkItems(conversation.id, harness, filePath, [...existing, ...newSearchMessages]);
      return true;
    } catch (err) {
      // Any failure falls back to the full reparse path on the next pass.
      console.warn(`Tail append failed for ${basename(filePath)}: ${err instanceof Error ? err.message : err}`);
      return false;
    }
  }

  /**
   * After a full parse, record tail-resume bookkeeping for append-only sources:
   * byte offset just past the last complete line, file identity, and the record
   * counts the importer consumed (from providerMetadata.tailResume, adjusted for
   * any trailing partial line the importer already counted).
   */
  private async recordResumeState(filePath: string, parsed: ParsedConversation): Promise<void> {
    try {
      const resumeMeta = parsed.providerMetadata?.tailResume as { recordCount: number; contentRecordCount: number } | undefined;
      if (!resumeMeta) return;
      const stat = statSync(filePath);
      const fd = openSync(filePath, "r");
      try {
        let window = 262144;
        let scanStart = 0;
        let buf = Buffer.alloc(0);
        let lastNewline = -1;
        while (true) {
          scanStart = Math.max(0, stat.size - window);
          buf = Buffer.alloc(stat.size - scanStart);
          const read = readSync(fd, buf, 0, buf.length, scanStart);
          buf = buf.subarray(0, read);
          lastNewline = buf.lastIndexOf(0x0a);
          if (lastNewline >= 0 || scanStart === 0) break;
          window *= 4;
        }
        let byteOffset: number;
        let trailing: string | null = null;
        if (lastNewline < 0) {
          byteOffset = 0;
          trailing = buf.toString("utf-8");
        } else if (scanStart + lastNewline + 1 < stat.size) {
          byteOffset = scanStart + lastNewline + 1;
          trailing = buf.subarray(lastNewline + 1).toString("utf-8");
        } else {
          byteOffset = stat.size;
        }
        const recordCount = resumeMeta.recordCount - (trailing && classifyJsonlLine(trailing) ? 1 : 0);
        const contentRecordCount = resumeMeta.contentRecordCount - (trailing && isContentRecordType(trailing) ? 1 : 0);
        await this.storage.setSourceResume(filePath, {
          byteOffset,
          inode: stat.ino,
          device: stat.dev,
          recordCount,
          contentRecordCount,
        });
      } finally {
        closeSync(fd);
      }
    } catch {
      // Resume bookkeeping is best-effort; failure just means full reparse next time.
    }
  }

  private debouncedIndex(filePath: string): void {
    const existing = this.debounceTimers.get(filePath);
    if (existing) clearTimeout(existing);
    const timer = setTimeout(async () => {
      this.debounceTimers.delete(filePath);
      try {
        await this.indexFile(filePath);
        this.fileModTimes.set(filePath, Date.now());
        console.log(`Re-indexed: ${basename(filePath)}`);
      } catch (e) {
        console.error(`Watch re-index failed for ${filePath}:`, e instanceof Error ? e.message : e);
      }
    }, this.debounceMs);
    this.debounceTimers.set(filePath, timer);
  }

  private sourceForFile(filePath: string): IndexSource | null {
    return this.indexSources.find((source) => filePath.startsWith(source.path)) ?? null;
  }
}

export interface ScanProject {
  harness: AgentHarness;
  projectPath: string;
  encodedDir: string;
  fileCount: number;
  newOrChanged: number;
}

export interface ScanPreview {
  watchPaths: string[];
  indexSources: IndexSource[];
  projects: ScanProject[];
  totalFiles: number;
  totalNewFiles: number;
  embeddingProvider: string;
  estimatedTokens: number;
  estimatedCost: number;
}

function chunkMessagesForWorkExtraction(messages: StoredMessage[]): WorkExtractionMessage[][] {
  const batches: WorkExtractionMessage[][] = [];
  let current: WorkExtractionMessage[] = [];
  let currentChars = 0;

  for (let index = 0; index < messages.length; index++) {
    const message = messages[index];
    const content = truncate(message.content, WORK_EXTRACTION_MAX_MESSAGE_CHARS);
    const entry: WorkExtractionMessage = {
      index,
      role: message.role,
      timestamp: message.timestamp,
      content,
    };
    const entryChars = content.length;
    const shouldFlush = current.length > 0
      && (current.length >= WORK_EXTRACTION_MESSAGE_BATCH_SIZE || currentChars + entryChars > WORK_EXTRACTION_MAX_BATCH_CHARS);

    if (shouldFlush) {
      batches.push(current);
      current = [];
      currentChars = 0;
    }

    current.push(entry);
    currentChars += entryChars;
  }

  if (current.length > 0) batches.push(current);
  return batches;
}

function formatWorkExtractionBatch(sourcePath: string, batch: WorkExtractionMessage[]): string {
  const messages = batch.map((message) => [
    `[${message.index}] ${message.role} ${message.timestamp}`,
    message.content,
  ].join("\n")).join("\n\n---\n\n");
  return `Source: ${sourcePath}\n\nMessages:\n${messages}`;
}

function parseWorkItemsResponse(content: string, minIndex: number, maxIndex: number): ParsedWorkItem[] {
  const parsed = parseJsonPayload(content);
  const rawItems = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === "object" && Array.isArray((parsed as { items?: unknown }).items)
      ? (parsed as { items: unknown[] }).items
      : [];

  const items: ParsedWorkItem[] = [];
  for (const rawItem of rawItems) {
    if (!rawItem || typeof rawItem !== "object") continue;
    const item = rawItem as Record<string, unknown>;
    const title = cleanText(item.title, 120);
    const description = cleanText(item.description, 700);
    if (!title || description.length < 12) continue;

    const startIndex = clampInteger(item.startIndex, minIndex, minIndex, maxIndex);
    const endIndex = clampInteger(item.endIndex, startIndex, startIndex, maxIndex);
    items.push({
      kind: cleanKind(item.kind),
      title,
      description,
      evidence: cleanText(item.evidence, 280) || null,
      startIndex,
      endIndex,
      confidence: clampNumber(item.confidence, 0.6, 0, 1),
    });
  }
  return items;
}

function parseJsonPayload(content: string): unknown {
  const trimmed = content.trim();
  const fenced = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/);
  const candidate = fenced ? fenced[1].trim() : trimmed;
  try {
    return JSON.parse(candidate);
  } catch {
    const arrayStart = candidate.indexOf("[");
    const arrayEnd = candidate.lastIndexOf("]");
    const objectStart = candidate.indexOf("{");
    const objectEnd = candidate.lastIndexOf("}");
    if (arrayStart !== -1 && arrayEnd > arrayStart && (objectStart === -1 || arrayStart < objectStart)) {
      try {
        return JSON.parse(candidate.slice(arrayStart, arrayEnd + 1));
      } catch {
        // Fall through and try object extraction.
      }
    }
    if (objectStart !== -1 && objectEnd > objectStart) {
      try {
        return JSON.parse(candidate.slice(objectStart, objectEnd + 1));
      } catch {
        // Fall through and report the parse failure below.
      }
    }
    throw new Error("LLM did not return parseable JSON");
  }
}

function dedupeWorkItems(items: ParsedWorkItem[]): ParsedWorkItem[] {
  const seen = new Set<string>();
  const deduped: ParsedWorkItem[] = [];
  for (const item of items) {
    const key = `${item.kind}:${normalizeKey(item.title)}:${normalizeKey(item.description).slice(0, 120)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(item);
  }
  return deduped;
}

function workItemId(harness: AgentHarness, sourcePath: string, sequence: number, item: ParsedWorkItem): string {
  const seed = `work:${sequence}:${item.startIndex}:${item.endIndex}:${item.kind}:${item.title}:${item.description}`;
  return `work:${harness}:${StorageService.generateId(sourcePath, seed, harness)}`;
}

function workItemEmbeddingText(item: ConversationWorkItem): string {
  const evidence = item.evidence ? `\nEvidence: ${item.evidence}` : "";
  return `${item.kind}: ${item.title}\n${item.description}${evidence}`;
}

function cleanKind(value: unknown): string {
  if (typeof value !== "string") return "task";
  const normalized = value.trim().toLowerCase();
  if (["task", "process", "decision", "artifact", "issue"].includes(normalized)) return normalized;
  return "task";
}

function cleanText(value: unknown, maxLength: number): string {
  if (typeof value !== "string") return "";
  return truncate(value.replace(/\s+/g, " ").trim(), maxLength);
}

function truncate(value: string, maxLength: number): string {
  if (value.length <= maxLength) return value;
  return `${value.slice(0, Math.max(0, maxLength - 3)).trimEnd()}...`;
}

function clampInteger(value: unknown, fallback: number, min: number, max: number): number {
  const parsed = typeof value === "number" ? value : Number.parseInt(String(value ?? ""), 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(parsed)));
}

function clampNumber(value: unknown, fallback: number, min: number, max: number): number {
  const parsed = typeof value === "number" ? value : Number.parseFloat(String(value ?? ""));
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

function normalizeKey(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}


const LISTING_HEAD_BYTES = 64 * 1024;
const LISTING_TAIL_BYTES = 16 * 1024;

/** Stable listing-tier stub id for a source file (real id arrives with the full parse). */
function listingStubId(filePath: string): string {
  return `listing:${createHash("sha256").update(filePath).digest("hex").slice(0, 16)}`;
}

/**
 * Cheap listing-tier probe for JSONL transcripts: read only the head and tail
 * of the file and pull out title/timestamps/cwd without a full parse.
 */
function cheapJsonlListing(filePath: string, harness: AgentHarness): {
  title: string;
  projectPath: string;
  startedAt: string;
  updatedAt: string;
} | null {
  let head = "";
  let tail = "";
  try {
    const fd = openSync(filePath, "r");
    try {
      const stat = fstatSync(fd);
      const size = stat.size;
      const headBuf = Buffer.alloc(Math.min(LISTING_HEAD_BYTES, size));
      if (headBuf.length > 0) {
        readSync(fd, headBuf, 0, headBuf.length, 0);
        head = headBuf.toString("utf-8");
      }
      const tailLen = Math.min(LISTING_TAIL_BYTES, Math.max(0, size - headBuf.length));
      if (tailLen > 0) {
        const tailBuf = Buffer.alloc(tailLen);
        readSync(fd, tailBuf, 0, tailLen, size - tailLen);
        tail = tailBuf.toString("utf-8");
      }
    } finally {
      closeSync(fd);
    }
  } catch {
    return null;
  }

  let startedAt = "";
  let updatedAt = "";
  let title = "";
  let cwd = "";
  let done = false;
  const scanChunk = (chunk: string) => {
    if (done) return;
    for (const line of chunk.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed.startsWith("{")) continue;
      let record: Record<string, unknown>;
      try {
        record = JSON.parse(trimmed) as Record<string, unknown>;
      } catch {
        continue;
      }
      const ts = typeof record.timestamp === "string" ? record.timestamp : "";
      if (ts) {
        if (!startedAt || ts < startedAt) startedAt = ts;
        if (!updatedAt || ts > updatedAt) updatedAt = ts;
      }
      if (!cwd) {
        for (const key of ["cwd", "cwd_path", "workingDirectory"]) {
          const value = record[key];
          if (typeof value === "string" && value) { cwd = value; break; }
        }
      }
      if (!title) {
        const text = listingRecordText(record);
        if (text) title = truncateTitle(text);
      }
      if (title && cwd && startedAt && updatedAt) { done = true; return; }
    }
  };
  scanChunk(head);
  scanChunk(tail);

  if (!title && !startedAt && !cwd) return null;
  const projectPath = cwd || (harness === "claude" ? decodeProjectPath(dirname(filePath)) : dirname(filePath));
  return { title: title || "Pending import", projectPath, startedAt, updatedAt };
}

function listingRecordText(record: Record<string, unknown>): string {
  const message = record.message as { content?: unknown } | undefined;
  for (const source of [message?.content, record.content, record.display, record.text]) {
    const text = listingTextFrom(source);
    if (text) return text;
  }
  return "";
}

function listingTextFrom(value: unknown): string {
  if (typeof value === "string") return value;
  if (!Array.isArray(value)) return "";
  const parts: string[] = [];
  for (const item of value) {
    if (typeof item === "string") { parts.push(item); continue; }
    if (item && typeof item === "object") {
      const block = item as { type?: string; text?: unknown };
      if ((block.type === "text" || block.type === undefined) && typeof block.text === "string") parts.push(block.text);
    }
  }
  return parts.join(" ").trim();
}

function parseHarnessFile(harness: AgentHarness, filePath: string): ParsedConversation | null {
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

function extractCodexContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((block) => {
      if (!block || typeof block !== "object") return "";
      const typed = block as Record<string, unknown>;
      if (typeof typed.text === "string") return typed.text;
      return "";
    })
    .filter(Boolean)
    .join("\n");
}

function claudeRecordToUniversalMessage(record: UserMessage | AssistantMessage, sourcePath: string, rawIndex: number): UniversalMessage {
  const role: UniversalRole = record.type === "assistant" ? "assistant" : "user";
  const content = record.type === "assistant"
    ? record.message.content.map((block) => claudeBlockToUniversal(block))
    : claudeUserContentToUniversal(record.message.content);

  return {
    id: scopedUniversalMessageId("claude", sourcePath, rawIndex, record.uuid),
    role,
    timestamp: record.timestamp ?? "",
    content,
    providerMessageId: record.uuid,
    model: record.type === "assistant" ? record.message.model : undefined,
    stopReason: record.type === "assistant" ? record.message.stop_reason : undefined,
    usage: record.type === "assistant" ? record.message.usage : undefined,
    provenance: {
      harness: "claude",
      sourcePath,
      rawIndex,
      parentId: record.parentUuid,
    },
    providerHints: {
      sessionId: record.sessionId,
      isSidechain: record.isSidechain,
    },
    providerRaw: record,
  };
}

function claudeUserContentToUniversal(content: string | Array<Record<string, unknown>>): UniversalContentBlock[] {
  if (typeof content === "string") return [{ type: "text", text: content }];
  return content.map((block) => claudeBlockToUniversal(block));
}

function claudeBlockToUniversal(block: Record<string, unknown>): UniversalContentBlock {
  switch (block.type) {
    case "text":
      return { type: "text", text: stringOrEmpty(block.text), providerType: "text", providerRaw: block };
    case "thinking":
      return {
        type: "thinking",
        thinking: stringOrEmpty(block.thinking),
        signature: stringOrUndefined(block.signature),
        providerType: "thinking",
        providerRaw: block,
      };
    case "tool_use":
      return {
        type: "tool_use",
        toolCallId: stringOrEmpty(block.id),
        name: stringOrEmpty(block.name),
        input: objectOrEmpty(block.input),
        providerType: "tool_use",
        providerRaw: block,
      };
    case "tool_result":
      return {
        type: "tool_result",
        toolCallId: stringOrEmpty(block.tool_use_id),
        content: typeof block.content === "string" ? block.content : JSON.stringify(block.content ?? ""),
        isError: typeof block.is_error === "boolean" ? block.is_error : undefined,
        providerType: "tool_result",
        providerRaw: block,
      };
    default:
      return { type: "unknown", raw: block, providerType: typeof block.type === "string" ? block.type : undefined, providerRaw: block };
  }
}

function codexRecordToUniversalMessage(record: CodexRecord, sourcePath: string, rawIndex: number): UniversalMessage {
  const role = normalizeRole(record.payload?.role);
  return {
    id: `${sourcePath}:${rawIndex}`,
    role,
    timestamp: record.timestamp ?? "",
    content: codexContentToUniversal(record.payload?.content),
    provenance: {
      harness: "codex",
      sourcePath,
      rawIndex,
    },
    providerHints: {
      payloadType: record.payload?.type,
    },
    providerRaw: record,
  };
}

function codexContentToUniversal(content: unknown): UniversalContentBlock[] {
  if (typeof content === "string") return [{ type: "text", text: content }];
  if (!Array.isArray(content)) return [];
  return content.map((block) => {
    if (!block || typeof block !== "object") {
      return { type: "unknown", raw: block } satisfies UniversalContentBlock;
    }
    const typed = block as Record<string, unknown>;
    switch (typed.type) {
      case "input_text":
      case "output_text":
      case "text":
        return { type: "text", text: stringOrEmpty(typed.text), providerType: String(typed.type), providerRaw: typed };
      default:
        return { type: "unknown", raw: typed, providerType: typeof typed.type === "string" ? typed.type : undefined, providerRaw: typed };
    }
  });
}

function universalToSearchMessage(message: UniversalMessage): ParsedMessage {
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

function rawEventFromRecord(harness: AgentHarness, raw: unknown, sourcePath: string, index: number): RawTranscriptEvent {
  const typed = raw && typeof raw === "object" ? raw as Record<string, unknown> : {};
  const timestamp = typeof typed.timestamp === "string" ? typed.timestamp : new Date(0).toISOString();
  const eventType = typeof typed.type === "string" ? typed.type : "unknown";
  return {
    id: StorageService.generateId(sourcePath, `${timestamp}:${index}:${eventType}`, harness),
    timestamp,
    harness,
    eventType,
    raw,
  };
}

function scopedUniversalMessageId(harness: AgentHarness, sourcePath: string, rawIndex: number, providerMessageId: string): string {
  return `${harness}:${StorageService.generateId(sourcePath, `message:${rawIndex}:${providerMessageId}`, harness)}`;
}

function normalizeRole(role: unknown): UniversalRole {
  if (role === "system" || role === "developer" || role === "user" || role === "assistant" || role === "tool") {
    return role;
  }
  return "user";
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

/** Harness-aware source discovery: each provider stores transcripts differently. */
function findSourceFiles(source: IndexSource): string[] {
  if (source.harness === "grok") return findGrokChatHistoryFiles(source.path);
  if (source.harness === "agy") return findAgyConversationDbs(source.path);
  return findJsonlFiles(source.path);
}

/** Grok Build: only chat_history.jsonl files are transcripts; skip summaries/lock/event files. */
function findGrokChatHistoryFiles(root: string): string[] {
  const results: string[] = [];
  try {
    const entries = readdirSync(root, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = join(root, entry.name);
      if (entry.isDirectory()) {
        results.push(...findGrokChatHistoryFiles(fullPath));
      } else if (entry.name === "chat_history.jsonl") {
        results.push(fullPath);
      }
    }
  } catch {
    // Skip directories we can't read.
  }
  return results;
}

/** Antigravity: per-conversation SQLite dbs live in <root>/conversations/*.db. */
function findAgyConversationDbs(root: string): string[] {
  const results: string[] = [];
  try {
    const conversationsDir = join(root, "conversations");
    for (const entry of readdirSync(conversationsDir, { withFileTypes: true })) {
      if (entry.isFile() && entry.name.endsWith(".db")) results.push(join(conversationsDir, entry.name));
    }
  } catch {
    // Missing/unreadable conversations dir.
  }
  return results;
}

function normalizeIndexSources(sources: Array<string | IndexSource>): IndexSource[] {
  return sources.map((source) =>
    typeof source === "string"
      ? { harness: "claude", path: source, format: "jsonl" }
      : { format: "jsonl", ...source },
  );
}

function findJsonlFiles(dir: string): string[] {
  const results: string[] = [];
  try {
    const entries = readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = join(dir, entry.name);
      if (entry.isDirectory()) {
        results.push(...findJsonlFiles(fullPath));
      } else if (entry.name.endsWith(".jsonl")) {
        results.push(fullPath);
      }
    }
  } catch {
    // Skip directories we can't read.
  }
  return results;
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
function decodeProjectPath(dirPath: string): string {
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

export { decodeProjectPath, resolveEncodedSegments };

function generateTitle(records: (UserMessage | AssistantMessage)[]): string {
  const firstUser = records.find((r): r is UserMessage => r.type === "user");
  if (!firstUser) return "Untitled conversation";

  return truncateTitle(extractTitleText(extractTextContent(firstUser)));
}

function generateTitleFromMessages(messages: ParsedMessage[]): string {
  const firstUser = messages.find((message) => message.role === "user");
  if (!firstUser) return "Untitled conversation";

  return truncateTitle(extractTitleText(firstUser.content));
}

function extractTitleText(text: string): string {
  const commandNameMatch = text.match(/<command-name>([^<]+)<\/command-name>/);
  if (commandNameMatch) {
    const commandName = commandNameMatch[1].trim();
    const argsMatch = text.match(/<command-args>([^<]*)<\/command-args>/);
    const args = argsMatch ? argsMatch[1].trim() : "";
    return args ? `${commandName} ${args}` : commandName;
  }

  return text.split("\n")[0].trim() || "Untitled conversation";
}

function truncateTitle(title: string): string {
  if (title.length <= 80) return title;
  return title.slice(0, 77) + "...";
}

function stringOrNull(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function stringOrUndefined(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function stringOrEmpty(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function objectOrEmpty(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return value as Record<string, unknown>;
}
