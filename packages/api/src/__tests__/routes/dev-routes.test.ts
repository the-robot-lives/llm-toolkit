import { afterEach, beforeEach, describe, test, expect } from "vitest";
import { Hono } from "hono";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDevRoutes } from "../../routes/dev-routes.ts";
import { EventLoopMonitor } from "../../services/event-loop-monitor.ts";
import { IndexerService } from "../../services/indexer.ts";
import { StorageService } from "../../services/storage.ts";
import { EmbeddingService } from "../../services/embeddings.ts";
import { LlmService } from "../../services/llm.ts";
import { ServiceSupervisor } from "../../services/service-supervisor.ts";

describe("dev routes", () => {
  let tempDir: string;
  let storage: StorageService;
  let supervisor: ServiceSupervisor;
  let monitor: EventLoopMonitor;

  beforeEach(async () => {
    tempDir = mkdtempSync(join(tmpdir(), "llm-toolkit-dev-routes-"));
    storage = new StorageService(":memory:");
    await storage.initialize();
    supervisor = new ServiceSupervisor({
      dataDir: tempDir,
      getConfig: () => ({ version: 1, services: [] }),
    });
    monitor = new EventLoopMonitor();
    monitor.start();
  });

  afterEach(() => {
    storage.close();
    rmSync(tempDir, { recursive: true, force: true });
  });

  test("GET /api/dev/health reports process, llm, embeddings, storage, indexer, services", async () => {
    const deps = {
      storage,
      indexer: new IndexerService(storage, []),
      embeddings: new EmbeddingService(),
      llm: new LlmService(),
      supervisor,
      eventLoop: monitor,
    };
    const app = new Hono();
    app.route("/api/dev", createDevRoutes(deps));

    const res = await app.request("/api/dev/health");
    expect(res.status).toBe(200);
    const body = await res.json();
    const data = body.data;

    expect(data.process.pid).toBe(process.pid);
    expect(typeof data.process.uptimeMs).toBe("number");
    expect(data.process.uptimeMs).toBeGreaterThanOrEqual(0);
    expect(typeof data.process.rssBytes).toBe("number");
    expect(data.process.rssBytes).toBeGreaterThan(0);
    expect(typeof data.process.eventLoopLagMs).toBe("number");
    expect(data.process.eventLoopLagMs).toBeGreaterThanOrEqual(0);

    expect(data.llm.available).toBe(false);
    expect(typeof data.llm.providerName).toBe("string");

    expect(data.embeddings.ready).toBe(false);
    expect(data.embeddings.provider).toBe("none");

    expect(data.storage.conversationCount).toBe(0);
    expect(data.storage.vectorAvailable).toBe(storage.vecAvailable);

    expect(data.indexer.status).toBe("idle");
    expect(data.indexer.progress).toEqual({ phase: "idle", current: 0, total: 0 });

    expect(Array.isArray(data.services)).toBe(true);
    expect(data.services).toEqual([]);
  });

  test("storage counts and service rows reflect live state", async () => {
    await storage.upsertConversation({
      id: "conv:one",
      harness: "claude",
      projectPath: "/tmp/proj",
      startedAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-01T00:00:00.000Z",
      messageCount: 1,
      title: "One",
      sourcePath: "/tmp/proj/a.jsonl",
      enrichment: "full",
    });

    const failingSupervisor = new ServiceSupervisor({
      dataDir: tempDir,
      getConfig: () => ({ version: 1, services: [{ name: "svc-a", command: "true" }] }),
    });
    const deps = {
      storage,
      indexer: new IndexerService(storage, []),
      embeddings: new EmbeddingService(),
      llm: new LlmService(),
      supervisor: failingSupervisor,
      eventLoop: monitor,
    };
    const app = new Hono();
    app.route("/api/dev", createDevRoutes(deps));

    const res = await app.request("/api/dev/health");
    const body = await res.json();
    expect(body.data.storage.conversationCount).toBe(1);
    expect(body.data.services).toEqual([{ name: "svc-a", status: "stopped", pid: 0, uptimeMs: 0 }]);
  });
});
