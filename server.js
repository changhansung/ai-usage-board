// ai-usage-board — tiny zero-dependency web server.
//   GET /            dashboard
//   GET /api/usage   normalized usage JSON (5-minute cache; ?force=1 bypasses)
//
// Binds 127.0.0.1 by default; set HOST=0.0.0.0 for Docker.

import http from "node:http";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { fetchAll } from "./providers/index.js";

const PORT = Number(process.env.PORT) || 5089;
const HOST = process.env.HOST || "127.0.0.1";
const CACHE_MS = Number(process.env.CACHE_MS) || 5 * 60 * 1000;
const publicDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "public");

let cache = null; // { at: epochMs, payload }
let inflight = null;

async function usage(force) {
  if (!force && cache && Date.now() - cache.at < CACHE_MS) return cache.payload;
  inflight ??= fetchAll()
    .then((payload) => {
      cache = { at: Date.now(), payload };
      return payload;
    })
    .finally(() => { inflight = null; });
  return inflight;
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host ?? "localhost"}`);

  if (url.pathname === "/api/usage") {
    try {
      const payload = await usage(url.searchParams.has("force"));
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(payload));
    } catch (err) {
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: String(err?.message ?? err) }));
    }
    return;
  }

  if (url.pathname === "/" || url.pathname === "/index.html") {
    try {
      const html = await readFile(path.join(publicDir, "index.html"));
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(html);
    } catch {
      res.writeHead(500);
      res.end("index.html missing");
    }
    return;
  }

  res.writeHead(404, { "Content-Type": "text/plain" });
  res.end("not found");
});

server.listen(PORT, HOST, () => {
  console.log(`ai-usage-board listening on http://${HOST}:${PORT}`);
});
