// Thread pagination (perf lane B): GET /:id/thread must serve from the indexed messages
// table with opaque-cursor keyset pagination — many pages, no duplication, stable order,
// bounded per-response payload (the >50 MB single-string failure class).
import { describe, test, expect, afterEach } from "vitest";
import { Hono } from "hono";
import { StorageService, type StoredMessage } from "../../services/storage.ts";
import { createConversationPortabilityRoutes } from "../../routes/conversation-portability.ts";
import type { ConversationPortabilityService } from "../../services/conversation-portability.ts";

const storages: StorageService[] = [];
async function makeStorage(): Promise<StorageService> {
  const storage = new StorageService(":memory:");
  await storage.initialize();
  storages.push(storage);
  return storage;
}
afterEach(() => {
  for (const s of storages) s.close();
  storages.length = 0;
});

async function seedConversation(storage: StorageService, id: string, messages: Array<{ role?: string; content: string }>) {
  await storage.upsertConversation({
    id,
    harness: "claude",
    projectPath: "/tmp/project",
    sourcePath: `/tmp/${id}.jsonl`,
    startedAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    messageCount: messages.length,
    title: `Thread ${id}`,
  });
  await storage.insertMessages(
    id,
    messages.map((m, i) => ({
      conversationId: id,
      role: m.role ?? (i % 2 === 0 ? "user" : "assistant"),
      content: m.content,
      timestamp: new Date(Date.parse("2026-01-01T00:00:00Z") + i * 1000).toISOString(),
    })),
  );
}

function makeApp(storage: StorageService) {
  return createConversationPortabilityRoutes({} as ConversationPortabilityService, storage);
}

interface ThreadPage {
  status: number;
  data: Array<{ type: string; uuid: string; timestamp: string; message: { role: string; content: string } }>;
  meta: { total: number; limit: number; nextCursor: string | null };
}

async function fetchPage(app: Hono, id: string, query = ""): Promise<ThreadPage> {
  const res = await app.request(`/${id}/thread${query}`);
  return { status: res.status, ...(await res.json()) };
}

describe("GET /:id/thread — cursor pagination over the messages table", () => {
  test("paginates a large message count across pages with no duplication and stable order", async () => {
    const storage = await makeStorage();
    const app = makeApp(storage);
    const n = 1200;
    const bodies = Array.from({ length: n }, (_, i) => `message body ${i} ${"x".repeat(64)}`);
    await seedConversation(storage, "conv-1", bodies.map((content) => ({ content })));

    const seen: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    let total = 0;
    do {
      const body = await fetchPage(app, "conv-1", cursor ? `?cursor=${encodeURIComponent(cursor)}` : "");
      expect(body.status).toBe(200);
      total = body.meta.total;
      for (const record of body.data) seen.push(record.message.content);
      cursor = body.meta.nextCursor;
      pages += 1;
      expect(pages).toBeLessThan(20); // traversal terminates
      expect(body.data.length).toBeLessThanOrEqual(200);
    } while (cursor);

    expect(pages).toBe(6); // 1200 rows / 200 default limit → exact keyset pages
    expect(total).toBe(n);
    expect(seen.length).toBe(n);
    expect(new Set(seen).size).toBe(n); // no duplication
    expect(seen).toEqual(bodies); // stable order across page boundaries
  });

  test("messages appended mid-walk appear at the tail of the cursor traversal", async () => {
    const storage = await makeStorage();
    const app = makeApp(storage);
    await seedConversation(storage, "conv-grow", Array.from({ length: 250 }, (_, i) => ({ content: `seed ${i}` })));

    const first = await fetchPage(app, "conv-grow");
    expect(first.data.length).toBe(200);
    expect(first.meta.nextCursor).not.toBeNull();

    // Indexer-style tail append while the client holds a cursor. Direct INSERT because
    // insertMessages() is replace-all (DELETE + reinsert), not an append.
    const insert = storage.getDb().prepare("INSERT INTO messages (conversation_id, role, content, timestamp) VALUES (?, ?, ?, ?)");
    for (let i = 0; i < 60; i++) {
      insert.run("conv-grow", i % 2 === 0 ? "user" : "assistant", `appended ${i}`, new Date().toISOString());
    }

    const seen: string[] = first.data.map((r) => r.message.content);
    let cursor: string | null = first.meta.nextCursor;
    let guard = 0;
    while (cursor && guard++ < 10) {
      const body = await fetchPage(app, "conv-grow", `?cursor=${encodeURIComponent(cursor)}`);
      for (const record of body.data) seen.push(record.message.content);
      cursor = body.meta.nextCursor;
    }

    expect(seen.filter((c) => c.startsWith("seed ")).length).toBe(250);
    expect(new Set(seen).size).toBe(seen.length); // no duplication
    expect(seen.filter((c) => c.startsWith("appended ")).length).toBe(60);
    expect(seen.indexOf("appended 0")).toBeGreaterThan(seen.lastIndexOf("seed 249"));
  });

  test("a 50MB-class conversation paginates with bounded per-page payloads", async () => {
    const storage = await makeStorage();
    const app = makeApp(storage);
    // ~8 MB of total content across a few huge rows: the legacy endpoint built one giant
    // JSON string of the whole conversation; each page response here must stay bounded
    // (8 MB char budget) and the walk must complete with zero loss or duplication.
    const big = "y".repeat(2 * 1024 * 1024);
    const messages = [
      ...Array.from({ length: 10 }, (_, i) => ({ content: `head ${i}` })),
      { content: big },
      { content: big },
      { content: big },
      { content: big },
      ...Array.from({ length: 10 }, (_, i) => ({ content: `tail ${i}` })),
    ];
    await seedConversation(storage, "conv-big", messages);

    const seen: string[] = [];
    const uuids: string[] = [];
    let cursor: string | null = null;
    let guard = 0;
    let maxPageChars = 0;
    do {
      const body = await fetchPage(app, "conv-big", cursor ? `?cursor=${encodeURIComponent(cursor)}` : "");
      expect(body.status).toBe(200);
      const raw = JSON.stringify(body);
      maxPageChars = Math.max(maxPageChars, raw.length);
      for (const record of body.data) {
        seen.push(record.message.content);
        uuids.push(record.uuid);
      }
      cursor = body.meta.nextCursor;
      guard += 1;
      expect(guard).toBeLessThan(10);
    } while (cursor);

    expect(seen.length).toBe(messages.length);
    expect(new Set(uuids).size).toBe(uuids.length); // no duplication (contents repeat by design)
    expect(seen[10]).toBe(big);
    expect(seen[13]).toBe(big);
    expect(maxPageChars).toBeLessThan(8_000_000 + 100_000); // bounded response, never one giant string
    expect(maxPageChars).toBeGreaterThan(1_000_000); // pages actually pack rows up to the budget
  });

  test("rejects a malformed cursor with 400", async () => {
    const storage = await makeStorage();
    const app = makeApp(storage);
    await seedConversation(storage, "conv-bad", [{ content: "hello" }]);
    const body = await fetchPage(app, "conv-bad", "?cursor=!!!not-base64!!!");
    expect(body.status).toBe(400);
    expect(body.data).toBeUndefined();
  });

  test("404s an unknown conversation", async () => {
    const storage = await makeStorage();
    const app = makeApp(storage);
    const body = await fetchPage(app, "missing-conv");
    expect(body.status).toBe(404);
  });

  test("caps limit at 1000 and honors explicit smaller limits", async () => {
    const storage = await makeStorage();
    const app = makeApp(storage);
    await seedConversation(storage, "conv-cap", Array.from({ length: 30 }, (_, i) => ({ content: `row ${i}` })));
    const capped = await fetchPage(app, "conv-cap", "?limit=5000");
    expect(capped.status).toBe(200);
    expect(capped.meta.limit).toBe(1000);
    expect(capped.data.length).toBe(30); // fewer rows than the cap → single page, no cursor
    expect(capped.meta.nextCursor).toBeNull();

    const small = await fetchPage(app, "conv-cap", "?limit=5");
    expect(small.meta.limit).toBe(5);
    expect(small.data.length).toBe(5);
    expect(small.meta.nextCursor).not.toBeNull();
  });
});
