import { describe, test, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, utimesSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { createStaticAssetRoutes, contentType } from "../../routes/static-assets.ts";

describe("static asset routes", () => {
  let webDist: string;

  beforeEach(() => {
    webDist = mkdtempSync(join(tmpdir(), "llm-toolkit-static-"));
    mkdirSync(join(webDist, "assets"), { recursive: true });
    writeFileSync(join(webDist, "index.html"), "<html><body>spa</body></html>");
    writeFileSync(join(webDist, "assets", "app-a1b2c3d4.js"), "console.log('hashed bundle');");
    writeFileSync(join(webDist, "favicon.ico"), "icon");
    // Deterministic mtime for If-Modified-Since assertions.
    const mtime = new Date("2026-06-01T12:00:00.000Z");
    utimesSync(join(webDist, "assets", "app-a1b2c3d4.js"), mtime, mtime);
    utimesSync(join(webDist, "index.html"), mtime, mtime);
  });

  afterEach(() => {
    rmSync(webDist, { recursive: true, force: true });
  });

  function app(): Hono {
    return new Hono().route("/", createStaticAssetRoutes(webDist));
  }

  test("streams a hashed asset with immutable cache-control, ETag and Last-Modified", async () => {
    const res = await app().request("/assets/app-a1b2c3d4.js");
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("console.log('hashed bundle');");
    expect(res.headers.get("content-type")).toBe("text/javascript; charset=utf-8");
    expect(res.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
    expect(res.headers.get("etag")).toMatch(/^W\//);
    expect(res.headers.get("last-modified")).toBe("Mon, 01 Jun 2026 12:00:00 GMT");
    expect(res.headers.get("content-length")).toBe(String("console.log('hashed bundle');".length));
  });

  test("ETag revalidation returns 304 with headers preserved", async () => {
    const first = await app().request("/assets/app-a1b2c3d4.js");
    const etag = first.headers.get("etag")!;
    const res = await app().request("/assets/app-a1b2c3d4.js", { headers: { "if-none-match": etag } });
    expect(res.status).toBe(304);
    expect(res.headers.get("etag")).toBe(etag);
    expect(res.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
    expect(await res.text()).toBe("");
  });

  test("If-Modified-Since newer than mtime returns 304", async () => {
    const res = await app().request("/assets/app-a1b2c3d4.js", {
      headers: { "if-modified-since": "Mon, 01 Jun 2026 12:00:01 GMT" },
    });
    expect(res.status).toBe(304);
  });

  test("If-Modified-Since older than mtime returns 200", async () => {
    const res = await app().request("/assets/app-a1b2c3d4.js", {
      headers: { "if-modified-since": "Mon, 01 Jun 2026 11:59:59 GMT" },
    });
    expect(res.status).toBe(200);
  });

  test("SPA fallback (index.html) is not immutable", async () => {
    const res = await app().request("/some/spa/route");
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("spa");
    expect(res.headers.get("cache-control")).toBe("public, max-age=0, must-revalidate");
    expect(res.headers.get("content-type")).toBe("text/html; charset=utf-8");
  });

  test("non-hashed root-level file revalidates instead of being immutable", async () => {
    const res = await app().request("/favicon.ico");
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("public, max-age=0, must-revalidate");
  });

  test("path traversal outside webDist falls back to the SPA index", async () => {
    const res = await app().request("/..%2f..%2fetc%2fpasswd");
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("spa");
  });

  test("contentType maps common extensions", () => {
    expect(contentType("x.css")).toBe("text/css; charset=utf-8");
    expect(contentType("x.woff2")).toBe("font/woff2");
    expect(contentType("x.bin")).toBe("application/octet-stream");
  });
});
