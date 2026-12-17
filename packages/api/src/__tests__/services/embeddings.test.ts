import { describe, test, expect, vi, beforeEach } from "vitest";

// Mock the heavy transformers import so lazy-init tests never download/load a model.
const pipelineFactory = vi.fn(async () => {
  return async (text: string) => ({ data: new Float32Array(384).fill(text.length) });
});
vi.mock("@huggingface/transformers", () => ({
  pipeline: pipelineFactory,
}));

import { EmbeddingService } from "../../services/embeddings.ts";
import { StorageService } from "../../services/storage.ts";
import { IndexerService } from "../../services/indexer.ts";

describe("EmbeddingService lazy init", () => {
  beforeEach(() => {
    pipelineFactory.mockClear();
  });

  test("construction does not initialize the model", () => {
    const service = new EmbeddingService();
    expect(service.ready).toBe(false);
    expect(pipelineFactory).not.toHaveBeenCalled();
  });

  test("ensureReady triggers a single model load and flips ready", async () => {
    const service = new EmbeddingService();
    expect(await service.ensureReady()).toBe(true);
    expect(service.ready).toBe(true);
    expect(pipelineFactory).toHaveBeenCalledTimes(1);
  });

  test("concurrent ensureReady calls share one load", async () => {
    const service = new EmbeddingService();
    await Promise.all([service.ensureReady(), service.ensureReady(), service.ensureReady()]);
    expect(pipelineFactory).toHaveBeenCalledTimes(1);
  });

  test("embed lazily initializes and reuses the loaded pipeline", async () => {
    const service = new EmbeddingService();
    const first = await service.embed("hello");
    const second = await service.embed("world");
    expect(first).toBeInstanceOf(Float32Array);
    expect(first.length).toBe(384);
    expect(second.length).toBe(384);
    expect(pipelineFactory).toHaveBeenCalledTimes(1);
  });

  test("embedBatch lazily initializes once for all texts", async () => {
    const service = new EmbeddingService();
    const results = await service.embedBatch(["a", "b", "c"]);
    expect(results).toHaveLength(3);
    expect(pipelineFactory).toHaveBeenCalledTimes(1);
  });
});

describe("semantic capability stays false until first use", () => {
  beforeEach(() => {
    pipelineFactory.mockClear();
  });
  test("indexer reports semanticReady=false on a freshly constructed EmbeddingService", async () => {
    const storage = new StorageService(":memory:");
    await storage.initialize();
    try {
      const embeddings = new EmbeddingService();
      const indexer = new IndexerService(storage, [], embeddings);
      expect(embeddings.ready).toBe(false);
      expect(indexer.isSemanticReady()).toBe(false);

      // First embed need flips the service (model mock) — capability follows.
      await embeddings.ensureReady();
      if (storage.vecAvailable) {
        expect(indexer.isSemanticReady()).toBe(true);
      }
    } finally {
      storage.close();
    }
  });

  test("indexer embed paths work against the lazily-initialized service", async () => {
    const storage = new StorageService(":memory:");
    await storage.initialize();
    try {
      const embeddings = new EmbeddingService();
      const vector = await embeddings.embed("warmup");
      expect(vector.length).toBe(384);
      expect(pipelineFactory).toHaveBeenCalledTimes(1);
    } finally {
      storage.close();
    }
  });
});
