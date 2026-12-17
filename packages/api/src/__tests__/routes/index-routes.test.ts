import { afterEach, beforeEach, describe, test, expect } from "vitest";
import { Hono } from "hono";
import { indexRoutes, createIndexRoutes } from "../../routes/index-routes.ts";
import { IndexerService } from "../../services/indexer.ts";
import { StorageService } from "../../services/storage.ts";

const app = new Hono();
app.route("/api/index", indexRoutes);

describe("index routes", () => {
  describe("POST /api/index/rebuild", () => {
    test("returns 200 with status started", async () => {
      const res = await app.request("/api/index/rebuild", { method: "POST" });
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data.status).toBe("started");
    });
  });

  describe("GET /api/index/status", () => {
    test("returns 200 with status idle", async () => {
      const res = await app.request("/api/index/status");
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data.status).toBe("idle");
      expect(body.data.lastIndexed).toBeNull();
      expect(body.data.conversationCount).toBe(0);
    });
  });

  describe("GET /api/index/status (real indexer)", () => {
    let storage: StorageService;
    let indexer: IndexerService;
    let routeApp: Hono;

    beforeEach(async () => {
      storage = new StorageService(":memory:");
      await storage.initialize();
      indexer = new IndexerService(storage, []);
      routeApp = new Hono();
      routeApp.route("/api/index", createIndexRoutes(indexer));
    });

    afterEach(() => {
      storage.close();
    });

    test("legacy fields stay byte-compatible and new fields are present on an empty store", async () => {
      const res = await routeApp.request("/api/index/status");
      expect(res.status).toBe(200);
      const body = await res.json();
      // Legacy keys unchanged.
      expect(body.data.status).toBe("idle");
      expect(body.data.lastIndexed).toBeNull();
      expect(body.data.conversationCount).toBe(0);
      expect(body.data.progress).toEqual({ phase: "idle", current: 0, total: 0 });
      // New additive keys.
      expect(body.data.capabilities).toEqual({ ftsReady: false, semanticReady: false, listingReady: false });
      expect(body.data.tiers).toEqual({ listing: 0, full: 0 });
      expect(body.data.durations).toEqual({});
    });

    test("capabilities and tiers reflect store contents", async () => {
      await storage.upsertConversation({
        id: "listing:one",
        harness: "claude",
        projectPath: "/tmp/proj",
        startedAt: "2026-12-01T00:00:00.000Z",
        updatedAt: "2026-12-01T00:00:00.000Z",
        messageCount: 0,
        title: "Listing stub",
        sourcePath: "/tmp/proj/session.jsonl",
        enrichment: "listing",
      });
      await storage.upsertConversation({
        id: "full:one",
        harness: "claude",
        projectPath: "/tmp/proj",
        startedAt: "2026-12-02T00:00:00.000Z",
        updatedAt: "2026-12-02T00:00:00.000Z",
        messageCount: 3,
        title: "Full conversation",
        sourcePath: "/tmp/proj/session2.jsonl",
        enrichment: "full",
      });

      const res = await routeApp.request("/api/index/status");
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data.capabilities.listingReady).toBe(true);
      expect(body.data.capabilities.semanticReady).toBe(false);
      expect(body.data.capabilities.ftsReady).toBe(false);
      expect(body.data.tiers).toEqual({ listing: 1, full: 1 });
      expect(body.data.conversationCount).toBe(2);
    });
  });
});
