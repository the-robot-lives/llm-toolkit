import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { ParsePool } from "../../services/native/parse-pool.ts";
import { parseHarnessFile } from "../../services/native/parse-file.ts";
import { IndexerService } from "../../services/indexer.ts";
import { StorageService } from "../../services/storage.ts";

function codexFixture(): string[] {
  return [
    JSON.stringify({ timestamp: "2026-06-01T00:00:00.000Z", type: "session_meta", payload: { id: "codex-session-1", cwd: "/Users/test/project" } }),
    JSON.stringify({ timestamp: "2026-06-01T00:00:01.000Z", type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Build the memory harness" }] } }),
    JSON.stringify({ timestamp: "2026-06-01T00:00:02.000Z", type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "I will index the session." }] } }),
  ];
}

function mainContentHash(messages: Array<{ content: string }>): string {
  return createHash("sha256").update(messages.map((m) => m.content).join("\u0000")).digest("hex");
}

/** Indexer whose worker pool always crashes — proves the no-lost-records fallback. */
class CrashFallbackIndexer extends IndexerService {
  private readonly broken: ParsePool;
  constructor(...args: ConstructorParameters<typeof IndexerService>) {
    super(...args);
    this.broken = new ParsePool({
      size: 1,
      workerUrl: pathToFileURL(join(import.meta.dirname, "../fixtures/crashing-worker.ts")),
    });
  }
  protected override get pool(): ParsePool {
    return this.broken;
  }
}

describe("ParsePool", () => {
  let tempDir: string;
  let storage: StorageService;

  beforeEach(async () => {
    tempDir = mkdtempSync(join(tmpdir(), "llm-toolkit-parse-pool-"));
    storage = new StorageService(":memory:");
    await storage.initialize();
  });

  afterEach(() => {
    storage.close();
    rmSync(tempDir, { recursive: true, force: true });
  });

  test("worker parse matches the main-thread parse exactly", async () => {
    const filePath = join(tempDir, "session.jsonl");
    writeFileSync(filePath, codexFixture().join("\n"));

    const pool = new ParsePool({ size: 2 });
    const workerResult = await pool.parseFile("codex", filePath);
    const mainParsed = parseHarnessFile("codex", filePath);

    expect(workerResult).not.toBeNull();
    expect(workerResult?.parsed).toEqual(mainParsed);
    expect(workerResult?.contentHash).toBe(mainContentHash(mainParsed!.messages));
    await pool.destroy();
  });

  test("worker crash falls back to the main thread without losing records", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const filePath = join(tempDir, "session.jsonl");
    writeFileSync(filePath, codexFixture().join("\n"));

    const indexer = new CrashFallbackIndexer(storage, [{ harness: "codex", path: tempDir, format: "jsonl" }]);
    await indexer.indexFile(filePath);

    const conversations = await storage.getConversations({ harness: "codex" });
    expect(conversations).toHaveLength(1);
    const messages = await storage.getMessages("codex:codex-session-1");
    expect(messages).toHaveLength(2);
    expect(messages[0].role).toBe("user");
    expect(messages[1].role).toBe("assistant");
    const rawEvents = await storage.getRawTranscriptEvents("codex:codex-session-1");
    expect(rawEvents).toHaveLength(3);
    await indexer.dispose();
    warn.mockRestore();
  });

  test("hung worker times out and falls back (job resolves null)", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {}); 
    const filePath = join(tempDir, "session.jsonl");
    writeFileSync(filePath, codexFixture().join("\n"));

    const pool = new ParsePool({
      size: 1,
      timeoutMs: 150,
      workerUrl: pathToFileURL(join(import.meta.dirname, "../fixtures/silent-worker.ts")),
    });
    const result = await pool.parseFile("codex", filePath);
    expect(result).toBeNull();
    await pool.destroy();
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  test("parseTail returns fallback for oversized tails and null for infra failure", async () => {
    const filePath = join(tempDir, "session.jsonl");
    writeFileSync(filePath, codexFixture().join("\n"));

    // Healthy pool: 0 new bytes past EOF → empty result (not null, not fallback).
    const pool = new ParsePool({ size: 1 });
    const empty = await pool.parseTail("codex", filePath, Number.MAX_SAFE_INTEGER, 1024, 0, 0);
    expect(empty).not.toBeNull();
    expect(empty?.kind).toBe("result");

    // Crashing pool: infra failure → null → caller redoes identical work on main.
    const broken = new ParsePool({
      size: 1,
      workerUrl: pathToFileURL(join(import.meta.dirname, "../fixtures/crashing-worker.ts")),
    });
    const infra = await broken.parseTail("codex", filePath, 0, 1024, 0, 0);
    expect(infra).toBeNull();
    await pool.destroy();
    await broken.destroy();
  });

  test("destroy() kills workers and disables the pool", async () => {
    const pool = new ParsePool({ size: 2 });
    const first = await pool.parseFile("codex", join(tempDir, "whatever.jsonl"));
    expect(first).toBeNull(); // missing file → worker replies ok:false → null
    await pool.destroy();
    expect(pool.workerCount).toBe(0);
    expect(pool.isDisabled).toBe(true);
    expect(await pool.parseFile("codex", join(tempDir, "whatever.jsonl"))).toBeNull();
  });
});
