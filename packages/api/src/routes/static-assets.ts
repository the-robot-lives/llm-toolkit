// Static asset routes :: SPA serving with streaming (createReadStream), ETag/Last-Modified
// conditional responses, and cache-control. Immutable (content-hashed) assets get
// `max-age=31536000, immutable`; everything else (index.html / SPA fallback) revalidates.

import { Hono } from "hono";
import { createReadStream, existsSync, statSync } from "node:fs";
import { extname, join, normalize, sep } from "node:path";
import { Readable } from "node:stream";
import type { Context } from "hono";

export function contentType(filePath: string): string {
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

function consoleAsset(root: string, requestPath: string): { path: string; type: string } {
  const index = join(root, "index.html");
  const decoded = decodeURIComponent(requestPath.split("?")[0] ?? "/");
  const relative = decoded.replace(/^\/+/, "");
  const candidate = normalize(join(root, relative));
  // Containment: require the candidate to sit *inside* root (separator-aware so
  // a sibling directory sharing root's prefix cannot slip through).
  const withinRoot = candidate.startsWith(root + sep);
  if (relative && withinRoot && existsSync(candidate) && statSync(candidate).isFile()) {
    return { path: candidate, type: contentType(candidate) };
  }
  return { path: index, type: "text/html; charset=utf-8" };
}

/** Vite-style content-hashed asset (`-<hash>.js`) or its source map. */
function isImmutableAsset(root: string, filePath: string): boolean {
  const rel = filePath.slice(root.length).replace(/^[/\\]/, "");
  if (/(^|\/)assets\//.test(rel)) return true;
  return /[-.][0-9a-f]{8,}\.[^/]+$/i.test(filePath);
}

function weakEtag(stat: { size: number; mtimeMs: number }): string {
  return `W/"${stat.size.toString(16)}-${Math.floor(stat.mtimeMs).toString(16)}"`;
}

function notModified(c: Context, etag: string, lastModified: string, cacheControl: string): Response {
  return c.body(null, 304, {
    ETag: etag,
    "Last-Modified": lastModified,
    "Cache-Control": cacheControl,
  });
}

function streamFile(c: Context, filePath: string, stat: { size: number }, headers: Record<string, string>): Response {
  const body = Readable.toWeb(createReadStream(filePath)) as unknown as ReadableStream;
  return c.newResponse(body, 200, {
    ...headers,
    "Content-Length": String(stat.size),
    "Accept-Ranges": "none",
  });
}

export function createStaticAssetRoutes(webDist: string): Hono {
  return new Hono().get("*", (c) => {
    if (c.req.path.startsWith("/api")) return c.notFound();
    const file = consoleAsset(webDist, c.req.path);
    const stat = statSync(file.path);
    const etag = weakEtag(stat);
    const lastModified = stat.mtime.toUTCString();
    const cacheControl = isImmutableAsset(webDist, file.path)
      ? "public, max-age=31536000, immutable"
      : "public, max-age=0, must-revalidate";
    const baseHeaders = { "Content-Type": file.type, ETag: etag, "Last-Modified": lastModified, "Cache-Control": cacheControl };

    const ifNoneMatch = c.req.header("if-none-match");
    if (ifNoneMatch) {
      const clientTags = ifNoneMatch.split(",").map((tag) => tag.trim().replace(/^W\//, ""));
      if (clientTags.includes(etag.replace(/^W\//, "")) || clientTags.includes("*")) {
        return notModified(c, etag, lastModified, cacheControl);
      }
    } else {
      const ifModifiedSince = c.req.header("if-modified-since");
      if (ifModifiedSince) {
        const since = Date.parse(ifModifiedSince);
        if (!Number.isNaN(since) && Math.floor(stat.mtimeMs / 1000) * 1000 <= since) {
          return notModified(c, etag, lastModified, cacheControl);
        }
      }
    }

    return streamFile(c, file.path, stat, baseHeaders);
  });
}
