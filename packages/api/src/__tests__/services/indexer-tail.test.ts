import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { IndexerService } from "../../services/indexer.ts";
import { StorageService } from "../../services/storage.ts";
import { classifyJsonlLine, splitCompleteLines } from "../../services/native/tail.ts";

function codexLine(ts: string, role: string, text: string): string {
  return JSON.stringify({
    timestamp: ts,
    type: "response_item",
    payload: { type: "message", role, content: [{ type: role === "user" ? "input_text" : "output_text", text }] },
  });
}

function grokLine(ts: string, type: string, text: string): string {
  return JSON.stringify({ type, timestamp: ts, content: text });
}

function codexMeta(id: string): string {
  return JSON.stringify({ timestamp: "2026-06-01T00:00:00.000Z", type: "session_meta", payload: { id, cwd: "/tmp/proj" } });
}

describe("tail-resume", () => {
  let storage: StorageService;
  let tempDir: string;

  beforeEach(async () => {
    storage = new StorageService(":memory:");
    await storage.initialize();
    tempDir = mkdtempSync(join(tmpdir(), "llm-toolkit-tail-"));
  });

  afterEach(() => {
    storage.close();
    rmSync(tempDir, { recursive: true, force: true });
  });

  test("splitCompleteLines excludes trailing partial line", () => {
    const buffer = Buffer.from('{"a":1}\n{"b":2}\n{"par', "utf-8");
    const { lines, newOffset } = splitCompleteLines(buffer, 0);
    expect(lines).toEqual(['{"a":1}', '{"b":2}']);
    expect(newOffset).toBe(16);
  });

  test("splitCompleteLines consumes buffer ending on newline", () => {
    const buffer = Buffer.from('{"a":1}\n{"b":2}\n', "utf-8");
    const { lines, newOffset } = splitCompleteLines(buffer, 0);
    expect(lines).toEqual(['{"a":1}', '{"b":2}']);
    expect(newOffset).toBe(buffer.length);
  });

  test("splitCompleteLines honors non-zero startOffset", () => {
    const buffer = Buffer.from('{"a":1}\n{"b":2}\n', "utf-8");
    const { lines, newOffset } = splitCompleteLines(buffer.subarray(8), 8);
    expect(lines).toEqual(['{"b":2}']);
    expect(newOffset).toBe(16);
  });

  test("classifyJsonlLine accepts objects, rejects arrays/scalars/garbage/blank", () => {
    expect(classifyJsonlLine('{"type":"user"}')).toBe(true);
    expect(classifyJsonlLine("[1,2,3]")).toBe(false);
    expect(classifyJsonlLine("42")).toBe(false);
    expect(classifyJsonlLine("not json")).toBe(false);
    expect(classifyJsonlLine("   ")).toBe(false);
  });

  test("codex tail append preserves prior raw events", async () => {
    const filePath = join(tempDir, "session.jsonl");
    const write = (s: string) => writeFileSync(filePath, s);
    write(codexMeta("codex-tail-1") + "\n" + codexLine("2026-06-01T00:00:01.000Z", "user", "first question") + "\n" + codexLine("2026-06-01T00:00:02.000Z", "assistant", "first answer") + "\n");

    const indexer = new IndexerService(storage, [{ harness: "codex", path: tempDir, format: "jsonl" }]);
    await indexer.indexFile(filePath);

    const conversations = await storage.getConversations({ harness: "codex" });
    expect(conversations).toHaveLength(1);
    const conversationId = conversations[0].id;
    const beforeEvents = await storage.getRawTranscriptEvents(conversationId);
    const beforeMessages = await storage.getMessages(conversationId);
    expect(beforeMessages.length).toBe(2);

    write(codexMeta("codex-tail-1") + "\n" + codexLine("2026-06-01T00:00:01.000Z", "user", "first question") + "\n" + codexLine("2026-06-01T00:00:02.000Z", "assistant", "first answer") + "\n" + codexLine("2026-06-01T00:00:03.000Z", "user", "second question") + "\n" + codexLine("2026-06-01T00:00:04.000Z", "assistant", "second answer") + "\n");

    await indexer.indexFile(filePath);

    const still = await storage.getConversations({ harness: "codex" });
    expect(still).toHaveLength(1);
    const afterEvents = await storage.getRawTranscriptEvents(conversationId);
    expect(afterEvents.length).toBe(beforeEvents.length + 2);
    const afterMessages = await storage.getMessages(conversationId);
    expect(afterMessages.length).toBe(beforeMessages.length + 2);
    expect(afterMessages.slice(0, beforeMessages.length)).toEqual(beforeMessages);
    expect(afterMessages.map((m) => m.content)).toContain("second question");
  });

  test("partial trailing line indexed exactly once across resumes", async () => {
    const filePath = join(tempDir, "session.jsonl");
    const write = (s: string) => writeFileSync(filePath, s);
    write(codexMeta("codex-tail-2") + "\n" + codexLine("2026-06-01T00:00:01.000Z", "user", "q1") + "\n" + codexLine("2026-06-01T00:00:02.000Z", "assistant", "a1") + "\n" + codexLine("2026-06-01T00:00:03.000Z", "user", "torn-q2"));
    const indexer = new IndexerService(storage, [{ harness: "codex", path: tempDir, format: "jsonl" }]);
    await indexer.indexFile(filePath);
    let messages = await storage.getMessages((await storage.getConversations({ harness: "codex" }))[0].id);
    // The full parse consumes the trailing torn line too; the resume offset simply
    // points back at it so the completed line is re-read (deduped by universal id).
    expect(messages.map((m) => m.content)).toEqual(["q1", "a1", "torn-q2"]);

    write(codexMeta("codex-tail-2") + "\n" + codexLine("2026-06-01T00:00:01.000Z", "user", "q1") + "\n" + codexLine("2026-06-01T00:00:02.000Z", "assistant", "a1") + "\n" + codexLine("2026-06-01T00:00:03.000Z", "user", "torn-q2") + "\n" + codexLine("2026-06-01T00:00:04.000Z", "assistant", "a2") + "\n");
    await indexer.indexFile(filePath);
    const conv = (await storage.getConversations({ harness: "codex" }))[0];
    messages = await storage.getMessages(conv.id);
    expect(messages.map((m) => m.content)).toEqual(["q1", "a1", "torn-q2", "a2"]);
    const events = await storage.getRawTranscriptEvents(conv.id);
    expect(events.filter((e) => e.eventType === "response_item").length).toBe(4);
  });

  test("truncation or identity change forces full reparse", async () => {
    const filePath = join(tempDir, "session.jsonl");
    const write = (s: string) => writeFileSync(filePath, s);
    write(codexMeta("codex-tail-3") + "\n" + codexLine("2026-06-01T00:00:01.000Z", "user", "q1") + "\n" + codexLine("2026-06-01T00:00:02.000Z", "assistant", "a1") + "\n");
    const indexer = new IndexerService(storage, [{ harness: "codex", path: tempDir, format: "jsonl" }]);
    await indexer.indexFile(filePath);
    const conv = (await storage.getConversations({ harness: "codex" }))[0];
    expect((await storage.getRawTranscriptEvents(conv.id)).length).toBe(3);

    // Rewrite from scratch (new content, smaller file => truncation detection).
    write(codexMeta("codex-tail-3") + "\n" + codexLine("2026-06-01T00:00:01.000Z", "user", "replaced question") + "\n" + codexLine("2026-06-01T00:00:02.000Z", "assistant", "replaced answer") + "\n" + codexLine("2026-06-01T00:00:03.000Z", "user", "q2") + "\n");
    await indexer.indexFile(filePath);
    const events = await storage.getRawTranscriptEvents(conv.id);
    expect(events.length).toBe(4);
    const messages = await storage.getMessages(conv.id);
    expect(messages.map((m) => m.content)).toEqual(["replaced question", "replaced answer", "q2"]);
  });

  test("debounce burst processes every changed file", async () => {
    const a = join(tempDir, "a.jsonl");
    const b = join(tempDir, "b.jsonl");
    writeFileSync(a, codexMeta("codex-burst-a") + "\n" + codexLine("2026-06-01T00:00:01.000Z", "user", "file a") + "\n");
    writeFileSync(b, codexMeta("codex-burst-b") + "\n" + codexLine("2026-06-01T00:00:01.000Z", "user", "file b") + "\n");
    const indexer = new IndexerService(
      storage,
      [{ harness: "codex", path: tempDir, format: "jsonl" }],
      undefined,
      undefined,
      { debounceMs: 10 },
    );
    (indexer as unknown as { debouncedIndex(path: string): void }).debouncedIndex(a);
    (indexer as unknown as { debouncedIndex(path: string): void }).debouncedIndex(b);
    await new Promise((resolve) => setTimeout(resolve, 250));
    const conversations = await storage.getConversations({ harness: "codex" });
    const ids = conversations.map((c) => c.id).sort();
    expect(ids).toEqual(["codex:codex-burst-a", "codex:codex-burst-b"]);
  });

  test("grok tail append never persists encrypted_content", async () => {
    const filePath = join(tempDir, "chat_history.jsonl");
    const write = (s: string) => writeFileSync(filePath, s);
    const reasoning = JSON.stringify({
      type: "reasoning",
      timestamp: "2026-06-01T00:00:01.000Z",
      summary: [{ type: "summary_text", summary: "thinking about it" }],
      encrypted_content: "SECRET-TAIL-PAYLOAD",
    });
    write(JSON.stringify({ type: "system", timestamp: "2026-06-01T00:00:00.000Z", content: "be helpful" }) + "\n" + reasoning + "\n" + grokLine("2026-06-01T00:00:02.000Z", "user", "grok question") + "\n");

    const indexer = new IndexerService(storage, [{ harness: "grok", path: tempDir, format: "jsonl" }]);
    await indexer.indexFile(filePath);
    let conv = (await storage.getConversations({ harness: "grok" }))[0];
    let payload = JSON.stringify(await storage.getRawTranscriptEvents(conv.id));
    expect(payload).not.toContain("SECRET-TAIL-PAYLOAD");

    write(JSON.stringify({ type: "system", timestamp: "2026-06-01T00:00:00.000Z", content: "be helpful" }) + "\n" + reasoning + "\n" + grokLine("2026-06-01T00:00:02.000Z", "user", "grok question") + "\n" + grokLine("2026-06-01T00:00:03.000Z", "assistant", "grok answer") + "\n");
    await indexer.indexFile(filePath);
    conv = (await storage.getConversations({ harness: "grok" }))[0];
    payload = JSON.stringify(await storage.getRawTranscriptEvents(conv.id));
    expect(payload).not.toContain("SECRET-TAIL-PAYLOAD");
    expect(JSON.stringify(await storage.getMessages(conv.id))).not.toContain("SECRET-TAIL-PAYLOAD");
    const messages = await storage.getMessages(conv.id);
    expect(messages.map((m) => m.content)).toContain("grok answer");
  });
});
