import type { AppConfig } from "@llm-toolkit/shared";

type Pipeline = (text: string, options: { pooling: string; normalize: boolean }) => Promise<{ data: Float32Array }>;

export class EmbeddingService {
  private pipeline: Pipeline | null = null;
  private modelName: string;
  private _ready = false;
  private initPromise: Promise<void> | null = null;

  constructor(config?: AppConfig["embedding"]) {
    this.modelName = config?.model ?? "Xenova/all-MiniLM-L6-v2";
  }

  get ready(): boolean {
    return this._ready;
  }

  get dimensions(): number {
    return 384;
  }

  async initialize(): Promise<void> {
    try {
      const { pipeline } = await import("@huggingface/transformers");
      this.pipeline = (await pipeline("feature-extraction", this.modelName, {
        dtype: "fp32",
      })) as unknown as Pipeline;
      this._ready = true;
      console.log(`Embedding model loaded: ${this.modelName}`);
    } catch (err) {
      console.warn(
        `Failed to load embedding model: ${err instanceof Error ? err.message : err}. Semantic search will be unavailable.`,
      );
      this._ready = false;
    }
  }

  /**
   * Lazy initialization: kicks off (and memoizes) the model load on first need.
   * Concurrent callers share a single in-flight load; a failed load is not
   * retried for the lifetime of the process (matches the eager-failure contract).
   */
  async ensureReady(): Promise<boolean> {
    if (this._ready) return true;
    if (!this.initPromise) this.initPromise = this.initialize();
    await this.initPromise;
    return this._ready;
  }

  async embed(text: string): Promise<Float32Array> {
    const ready = await this.ensureReady();
    if (!ready || !this.pipeline) throw new Error("EmbeddingService not initialized");
    const result = await this.pipeline(text, { pooling: "mean", normalize: true });
    return new Float32Array(result.data);
  }

  async embedBatch(texts: string[]): Promise<Float32Array[]> {
    const results: Float32Array[] = [];
    for (const text of texts) {
      results.push(await this.embed(text));
    }
    return results;
  }
}
