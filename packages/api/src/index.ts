// 〚📁:d94fd483-e043-5e10-bba1-a024b89d52d4〛 API entrypoint :: Hono app assembly — CORS, route mounting, SPA static serving, boot.

import { Hono } from "hono";
import { cors } from "hono/cors";
import { logger } from "hono/logger";
import { serve } from "@hono/node-server";
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { homedir } from "node:os";
import type { IndexSource } from "@llm-toolkit/shared";
import { loadNplPluginConfig } from "@llm-toolkit/shared";
import { createConversationRoutes } from "./routes/conversations.ts";
import { createConversationPortabilityRoutes } from "./routes/conversation-portability.ts";
import { ConversationPortabilityService } from "./services/conversation-portability.ts";
import { createSearchRoutes } from "./routes/search.ts";
import { createDatasetRoutes } from "./routes/datasets.ts";
import { createConfigRoutes, loadConfig } from "./routes/config.ts";
import { createIndexRoutes } from "./routes/index-routes.ts";
import { createPromptRoutes } from "./routes/prompts.ts";
import { ProjectCatalog } from "./services/project-catalog.ts";
import { createProjectRoutes } from "./routes/projects.ts";
import { createTagRoutes } from "./routes/tags.ts";
import { createLlmRoutes } from "./routes/llm.ts";
import { createSkillRoutes } from "./routes/skills.ts";
import { createArtifactRoutes } from "./routes/artifacts.ts";
import { createServiceRoutes } from "./routes/services.ts";
import { createDevRoutes } from "./routes/dev-routes.ts";
import { EventLoopMonitor } from "./services/event-loop-monitor.ts";
import { createMemoryRoutes } from "./routes/memory.ts";
import { createToborRoutes } from "./routes/tobor.ts";
import { createRemoteMemoryRoutes } from "./routes/remote-memory.ts";
import { createMemoryExtractionRoutes } from "./routes/memory-extraction.ts";
import { MemoryExtractionService } from "./services/memory-extraction.ts";
import { RemoteMemoryService } from "./services/remote-memory.ts";
import { ServiceSupervisor } from "./services/service-supervisor.ts";
import { StorageService } from "./services/storage.ts";
import { IndexerService } from "./services/indexer.ts";
import { SearchService } from "./services/search.ts";
import { EmbeddingService } from "./services/embeddings.ts";
import { LlmService } from "./services/llm.ts";

const dataDir = process.env.LLM_TOOLKIT_DATA_DIR ?? process.env.CLAUDE_ASSIST_DATA_DIR ?? join(homedir(), ".llm-toolkit");
const dbPath = join(dataDir, "llm-toolkit.db");

const defaultIndexSources: IndexSource[] = [
  { harness: "claude", path: join(homedir(), ".claude", "projects"), format: "jsonl", label: "Claude Code" },
  { harness: "codex", path: join(homedir(), ".codex", "sessions"), format: "jsonl", label: "Codex" },
  { harness: "grok", path: join(homedir(), ".grok", "sessions"), format: "jsonl", label: "Grok Build" },
  { harness: "agy", path: join(homedir(), ".gemini", "antigravity-cli"), format: "auto", label: "Antigravity" },
];
const watchPaths = process.env.LLM_TOOLKIT_WATCH_PATHS ?? process.env.CLAUDE_ASSIST_WATCH_PATHS;
const indexSources = watchPaths
  ? watchPaths.split(":").map((path) => ({ harness: "claude" as const, path, format: "jsonl" as const }))
  : defaultIndexSources;

const embeddings = new EmbeddingService();
const storage = new StorageService(dbPath);
const llmService = new LlmService();
const indexer = new IndexerService(storage, indexSources, embeddings, llmService);
const searchService = new SearchService(storage, embeddings);
const projectCatalog = new ProjectCatalog(storage);

const projectRoot = process.env.LLM_TOOLKIT_PROJECT_ROOT ?? null;
const supervisor = new ServiceSupervisor({
  dataDir,
  projectRoot,
  getConfig: () => loadNplPluginConfig({ cwd: projectRoot ?? process.cwd() }).config,
});

const eventLoopMonitor = new EventLoopMonitor();
eventLoopMonitor.start();

const app = new Hono();

// OAuth authorization codes must never enter request logs.
app.use("*", (c, next) => ["/api/remote-memory/oauth/callback", "/api/tobor/oauth/callback"].includes(c.req.path) ? next() : logger()(c, next));
app.use(
  "*",
  cors({
    origin: (origin) => {
      if (!origin) return "";
      try {
        const host = new URL(origin).hostname;
        if (host === "localhost" || host === "127.0.0.1") return origin;
      } catch {
        /* ignore */
      }
      return "http://localhost:3100";
    },
  }),
);

app.get("/api/health", (c) => c.json({ status: "ok" }));

app.route("/api/conversations", createConversationPortabilityRoutes(new ConversationPortabilityService(storage, indexer)));
app.route("/api/conversations", createConversationRoutes(storage, searchService, indexer, projectCatalog, llmService));
app.route("/api/search", createSearchRoutes(searchService));
app.route("/api/datasets", createDatasetRoutes(storage));
app.route("/api/config", createConfigRoutes(storage, llmService));
app.route("/api/index", createIndexRoutes(indexer));
app.route("/api/prompts", createPromptRoutes(storage));
app.route("/api/projects", createProjectRoutes(storage, projectCatalog));
app.route("/api/tags", createTagRoutes(storage));
app.route("/api/llm", createLlmRoutes(llmService, storage));
app.route("/api/skills", createSkillRoutes(storage));
app.route("/api/agents", createArtifactRoutes(storage, "agents"));
app.route("/api/commands", createArtifactRoutes(storage, "commands"));
app.route("/api/mcp", createArtifactRoutes(storage, "mcp"));
app.route("/api/services", createServiceRoutes(supervisor, { projectRoot }));
app.route("/api/dev", createDevRoutes({
  storage,
  indexer,
  embeddings,
  llm: llmService,
  supervisor,
  eventLoop: eventLoopMonitor,
}));
app.route("/api/memory", createMemoryRoutes());
const remoteMemory = new RemoteMemoryService(dataDir);
app.route("/api/remote-memory", createRemoteMemoryRoutes(remoteMemory));
app.route("/api/memory-extraction", createMemoryExtractionRoutes(new MemoryExtractionService(storage, llmService, remoteMemory)));
app.route("/api/tobor", createToborRoutes(undefined, projectCatalog));

const webDist = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "web", "dist");
if (existsSync(join(webDist, "index.html"))) {
  app.get("*", (c) => {
    if (c.req.path.startsWith("/api")) return c.notFound();
    const file = consoleAsset(webDist, c.req.path);
    const body = readFileSync(file.path);
    return c.body(body, 200, { "Content-Type": file.type });
  });
}

const port = Number(process.env.PORT) || 3100;

async function start() {
  const { mkdirSync } = await import("node:fs");
  mkdirSync(dataDir, { recursive: true });

  await storage.initialize();
  console.log(`Database initialized at ${dbPath}`);

  // Adopt/reap leftover service pid files before serving.
  await Promise.resolve(supervisor.reconcile());

  // Load config from DB and initialize LLM service
  const config = loadConfig(storage);
  llmService.setProfiles(
    config.llmProfiles ?? [],
    config.defaultProfileId ?? "",
    config.defaultLocalProfileId,
  );
  indexer.setIndexingDefaults({
    preferLocal: config.indexing?.preferLocal ?? true,
    deepWindowDays: config.indexing?.deepWindowDays ?? 14,
  });
  const llmReady = config.llm
    ? llmService.initialize(config.llm).then(() => {
      if (llmService.available) {
        console.log(`LLM inference ready — provider: ${llmService.providerName}`);
      }
    })
    : Promise.resolve();

  const embeddingsReady = embeddings.initialize().then(() => {
    if (embeddings.ready) {
      console.log("Embedding model ready — semantic search enabled");
    }
  });

  // This local console holds OAuth grants. Never expose it on LAN interfaces.
  serve({ fetch: app.fetch, port, hostname: "127.0.0.1" }, async () => {
    console.log(`llm-toolkit api listening on http://localhost:${port}`);
    console.log(`Watching: ${indexSources.map((source) => `${source.harness}:${source.path}`).join(", ")}`);

    const stats = await storage.getStats();
    if (stats.conversationCount === 0) {
      console.log("No conversations indexed — running initial index...");
      // Listing/scan start immediately so conversations appear without waiting
      // on the LLM/embedding-model warmup. llmReady/embeddingsReady still run
      // in parallel; the describe/embed phases self-gate on their readiness
      // (llmForPass / embeddings.ready guards in the indexer).
      indexer.indexAll()
        .then((result) => {
          console.log(`Initial index: ${result.indexed} indexed, ${result.errors} errors, ${result.skipped} skipped`);
        })
        .catch((err) => {
          console.error("Initial index failed:", err instanceof Error ? err.message : err);
        });
      void llmReady.catch(() => { /* logged downstream */ });
      void embeddingsReady.catch(() => { /* logged downstream */ });
    }

    if ((process.env.LLM_TOOLKIT_WATCH ?? process.env.CLAUDE_ASSIST_WATCH) !== "false") {
      indexer.watch();
    }

    supervisor.autostartEnabled().catch((err) => {
      console.error("Service autostart failed:", err);
    });
  });
}

start().catch((err) => {
  console.error("Failed to start:", err);
  process.exit(1);
});

export { app, storage, indexer, searchService, llmService };

function consoleAsset(root: string, requestPath: string): { path: string; type: string } {
  const index = join(root, "index.html");
  const decoded = decodeURIComponent(requestPath.split("?")[0] ?? "/");
  const relative = decoded.replace(/^\/+/, "");
  const candidate = normalize(join(root, relative));
  if (relative && candidate.startsWith(root) && existsSync(candidate) && statSync(candidate).isFile()) {
    return { path: candidate, type: contentType(candidate) };
  }
  return { path: index, type: "text/html; charset=utf-8" };
}

function contentType(filePath: string): string {
  switch (extname(filePath).toLowerCase()) {
    case ".html": return "text/html; charset=utf-8";
    case ".js": return "text/javascript; charset=utf-8";
    case ".css": return "text/css; charset=utf-8";
    case ".json": return "application/json";
    case ".svg": return "image/svg+xml";
    case ".png": return "image/png";
    case ".ico": return "image/x-icon";
    case ".woff2": return "font/woff2";
    case ".map": return "application/json";
    default: return "application/octet-stream";
  }
}
