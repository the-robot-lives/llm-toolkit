// 〚📁:6d51c8f2-3e4a-4c95-a6b7-0f2e9d1a7c44〛 Dev routes :: /api/dev/health — process/service self-report from in-memory state.

import { Hono } from "hono";
import type { IndexerService } from "../services/indexer.ts";
import type { EmbeddingService } from "../services/embeddings.ts";
import type { LlmService } from "../services/llm.ts";
import type { StorageService } from "../services/storage.ts";
import type { ServiceSupervisor } from "../services/service-supervisor.ts";
import { EventLoopMonitor } from "../services/event-loop-monitor.ts";

export interface DevRoutesDeps {
  storage: StorageService;
  indexer: IndexerService;
  embeddings: EmbeddingService;
  llm: LlmService;
  supervisor: ServiceSupervisor;
  eventLoop: EventLoopMonitor;
}

export function createDevRoutes(deps: DevRoutesDeps): Hono {
  const routes = new Hono();

  routes.get("/health", (c) => {
    const mem = process.memoryUsage();
    const status = deps.indexer.getStatus();
    const services = deps.supervisor.statusAll();
    return c.json({ data: {
      process: {
        pid: process.pid,
        uptimeMs: Math.round(process.uptime() * 1000),
        rssBytes: mem.rss,
        eventLoopLagMs: deps.eventLoop.lag,
      },
      llm: { available: deps.llm.available, providerName: deps.llm.providerName },
      embeddings: { ready: deps.embeddings.ready, provider: deps.embeddings.ready ? "local" : "none" },
      storage: {
        conversationCount: status.conversationCount,
        vectorAvailable: deps.storage.vecAvailable,
      },
      indexer: { status: status.status, progress: deps.indexer.progress },
      services: Object.entries(services).map(([name, svc]) => ({
        name,
        status: svc.status,
        pid: svc.pid ?? 0,
        uptimeMs: svc.uptimeMs ?? 0,
      })),
    } });
  });

  return routes;
}
