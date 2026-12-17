// 〚📁:parse-pool〛 Bounded reusable worker pool :: off-main parse/hash for the indexer.
// Owns: worker lifecycle (lazy spawn, reuse), FIFO job queue, per-job timeout, crash
// handling, graceful destroy.
// Works with: native/parse-worker.ts (worker entry + protocol), indexer.ts (sole consumer).
// Invariants: the pool never loses a file — every failure mode (worker crash, timeout,
// spawn failure, destroy with in-flight jobs) resolves null so the caller falls back to the
// identical main-thread implementation in native/parse-file.ts. better-sqlite3 stays on the
// main thread; workers only parse/normalize/hash. The worker entry URL is derived from this
// module's own URL, so the same code resolves the .ts entry under tsx/vitest and the .js
// entry in the compiled dist bundle.

import { availableParallelism } from "node:os";
import { Worker } from "node:worker_threads";
import type { AgentHarness } from "@llm-toolkit/shared";
import type { WorkerParseFileResult, WorkerResponse, WorkerTailResult } from "./parse-worker.ts";

export const PARSE_WORKERS_ENV = "LLM_TOOLKIT_PARSE_WORKERS";
const DEFAULT_MAX_WORKERS = 4;
const DEFAULT_JOB_TIMEOUT_MS = 5 * 60_000;

interface QueuedJob {
  message: Record<string, unknown> & { id: number };
  resolve: (value: WorkerResponse | null) => void;
}

interface PoolWorker {
  worker: Worker;
  currentJobId: number | null;
}

export interface ParsePoolOptions {
  /** Max concurrent workers; default min(cpus-1, 4), override via LLM_TOOLKIT_PARSE_WORKERS. */
  size?: number;
  /** Per-job timeout; on expiry the job is failed (caller falls back) and the worker killed. */
  timeoutMs?: number;
  /** Override the worker entry URL (tests / exotic bundlers). */
  workerUrl?: URL | string;
}

export function defaultParsePoolSize(): number {
  const raw = process.env[PARSE_WORKERS_ENV];
  if (raw !== undefined) {
    const parsed = Number.parseInt(raw, 10);
    if (Number.isFinite(parsed)) return Math.max(0, parsed);
  }
  return Math.min(Math.max(1, availableParallelism() - 1), DEFAULT_MAX_WORKERS);
}

type TailOutcome =
  | { kind: "result"; result: WorkerTailResult }
  | { kind: "fallback" };

export class ParsePool {
  private readonly size: number;
  private readonly timeoutMs: number;
  private readonly workerUrl: URL | string;
  private readonly workers: PoolWorker[] = [];
  private readonly idle: PoolWorker[] = [];
  private readonly queue: QueuedJob[] = [];
  private readonly pending = new Map<number, {
    resolve: (value: WorkerResponse | null) => void;
    timer: ReturnType<typeof setTimeout> | null;
    worker: PoolWorker | null;
  }>();
  private nextJobId = 1;
  private disabled = false;
  private destroyed = false;

  constructor(options: ParsePoolOptions = {}) {
    this.size = Math.max(0, options.size ?? defaultParsePoolSize());
    this.timeoutMs = options.timeoutMs ?? DEFAULT_JOB_TIMEOUT_MS;
    this.workerUrl = options.workerUrl ?? ParsePool.resolveWorkerUrl();
    if (this.size === 0) this.disabled = true;
  }

  /** Worker entry next to this module: .ts under tsx/vitest, .js in the compiled dist. */
  static resolveWorkerUrl(): URL {
    const here = import.meta.url;
    const ext = here.endsWith(".js") ? ".js" : ".ts";
    return new URL(`./parse-worker${ext}`, here);
  }

  get isDisabled(): boolean {
    return this.disabled;
  }

  get workerCount(): number {
    return this.workers.length;
  }

  /** Pending jobs (running + queued); used by tests and destroy(). */
  get pendingCount(): number {
    return this.pending.size + this.queue.length;
  }

  parseFile(harness: AgentHarness, filePath: string): Promise<WorkerParseFileResult | null> {
    return this.run({ kind: "parse-file", harness, filePath }).then((response) => {
      if (!response || !response.ok || response.kind !== "parse-file") return null;
      return response.result;
    });
  }

  /**
   * Outcomes: null = infra failure (caller retries on the main thread);
   * fallback = parse-level fallback (caller must fall back to a full reparse);
   * result = incremental tail succeeded.
   */
  parseTail(harness: AgentHarness, filePath: string, byteOffset: number, maxBytes: number, baseRecordIndex: number, baseContentIndex: number): Promise<TailOutcome | null> {
    return this.run({ kind: "parse-tail", harness, filePath, byteOffset, maxBytes, baseRecordIndex, baseContentIndex }).then((response) => {
      if (!response || !response.ok || response.kind !== "parse-tail") return null;
      if (response.outcome === "fallback") return { kind: "fallback" as const };
      return { kind: "result" as const, result: response.result };
    });
  }

  /** Destroy immediately: in-flight and queued jobs resolve null (callers fall back). */
  async destroy(): Promise<void> {
    this.destroyed = true;
    this.disabled = true;
    const exits: Promise<void>[] = [];
    for (const pw of this.workers) {
      exits.push(new Promise((resolve) => pw.worker.once("exit", () => resolve())));
    }
    for (const job of this.queue) job.resolve(null);
    this.queue.length = 0;
    for (const entry of this.pending.values()) {
      if (entry.timer) clearTimeout(entry.timer);
      entry.resolve(null);
    }
    this.pending.clear();
    for (const pw of this.workers) pw.worker.terminate();
    this.idle.length = 0;
    this.workers.length = 0;
    await Promise.all(exits);
  }

  private run(message: Record<string, unknown> & { kind: string }): Promise<WorkerResponse | null> {
    if (this.disabled || this.destroyed) return Promise.resolve(null);
    const id = this.nextJobId++;
    return new Promise<WorkerResponse | null>((resolve) => {
      const dispatch = () => {
        if (this.destroyed) return resolve(null);
        const pw = this.takeWorker();
        if (!pw) {
          if (this.disabled) return resolve(null); // spawn failed — never leave a job stranded
          this.queue.push({ message: { ...message, id }, resolve });
          return;
        }
        this.startJob(pw, id, { ...message, id }, resolve);
      };
      dispatch();
    });
  }

  private takeWorker(): PoolWorker | null {
    const idleWorker = this.idle.pop();
    if (idleWorker) return idleWorker;
    if (this.workers.length < this.size) return this.spawnWorker();
    return null;
  }

  private spawnWorker(): PoolWorker | null {
    let worker: Worker;
    try {
      worker = new Worker(this.workerUrl);
    } catch (err) {
      // Worker support unavailable in this runtime — permanently disable the pool;
      // every job resolves null and the caller uses the main-thread path.
      console.warn(`Parse pool disabled (worker spawn failed): ${err instanceof Error ? err.message : err}`);
      this.disabled = true;
      return null;
    }
    const pw: PoolWorker = { worker, currentJobId: null };
    this.workers.push(pw);

    worker.on("message", (response: WorkerResponse) => {
      const entry = this.pending.get(response.id);
      if (!entry || entry.worker !== pw) return;
      this.finish(pw, entry, response);
    });

    worker.on("error", (err) => {
      console.warn(`Parse worker crashed: ${err instanceof Error ? err.message : err}`);
      this.failWorkerJobs(pw);
      this.retire(pw);
    });

    worker.on("exit", () => {
      if (this.workers.includes(pw)) {
        this.failWorkerJobs(pw);
        this.retire(pw);
      }
    });

    return pw;
  }

  private startJob(pw: PoolWorker, id: number, message: Record<string, unknown>, resolve: (value: WorkerResponse | null) => void): void {
    const entry = {
      resolve,
      timer: null as ReturnType<typeof setTimeout> | null,
      worker: pw,
    };
    this.pending.set(id, entry);
    pw.currentJobId = id;
    if (this.timeoutMs > 0) {
      entry.timer = setTimeout(() => {
        if (!this.pending.has(id)) return;
        console.warn(`Parse job ${id} timed out after ${this.timeoutMs}ms — falling back to main thread`);
        const timedOut = this.pending.get(id);
        this.pending.delete(id);
        timedOut?.resolve(null);
        pw.worker.terminate();
        this.retire(pw);
      }, this.timeoutMs);
    }
    pw.worker.postMessage(message);
  }

  private finish(pw: PoolWorker, entry: { resolve: (value: WorkerResponse | null) => void; timer: ReturnType<typeof setTimeout> | null; worker: PoolWorker | null }, response: WorkerResponse): void {
    if (entry.timer) clearTimeout(entry.timer);
    this.pending.delete(response.id);
    entry.resolve(response);
    pw.currentJobId = null;
    // Reuse: worker goes back to the idle list (or serves the next queued job).
    const next = this.queue.shift();
    if (next && !this.destroyed) {
      this.startJob(pw, next.message.id, next.message, next.resolve);
    } else if (!this.destroyed) {
      this.idle.push(pw);
    }
  }

  private failWorkerJobs(pw: PoolWorker): void {
    for (const [id, entry] of [...this.pending]) {
      if (entry.worker !== pw) continue;
      if (entry.timer) clearTimeout(entry.timer);
      this.pending.delete(id);
      entry.resolve(null);
    }
  }

  private retire(pw: PoolWorker): void {
    const idx = this.workers.indexOf(pw);
    if (idx >= 0) this.workers.splice(idx, 1);
    const idleIdx = this.idle.indexOf(pw);
    if (idleIdx >= 0) this.idle.splice(idleIdx, 1);
    // If queued work remains and we dropped below capacity, spawn a replacement.
    const next = this.queue.shift();
    if (next && !this.destroyed) {
      const replacement = this.takeWorker();
      if (replacement) this.startJob(replacement, next.message.id, next.message, next.resolve);
      else if (this.disabled) next.resolve(null); // never strand queued work on a dead pool
      else this.queue.unshift(next);
    }
  }
}

export type { WorkerParseFileResult, WorkerResponse, WorkerTailResult };
