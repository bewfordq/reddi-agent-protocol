/**
 * `rap-provider test-page`: serves the starter test page (built into
 * dist/page) on this machine only, so an operator can open a devnet Budget
 * from their browser wallet and pay their own provider before going live.
 * The page is static: it holds no key and talks to the provider and to devnet
 * from the browser.
 */
import { createServer, type Server } from "node:http";
import { existsSync, readFileSync, statSync } from "node:fs";
import { extname, join, normalize, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type { ProviderConfig } from "./config.js";

export const DEFAULT_TEST_PAGE_PORT = 5173;
export const TEST_PAGE_DIR = fileURLToPath(new URL("../page/", import.meta.url));

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".json": "application/json; charset=utf-8",
};

/** The page may call any https provider, a local one, and devnet RPC (with its websocket); it loads nothing from elsewhere. */
export const TEST_PAGE_CSP = "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; media-src blob:; connect-src 'self' https: wss: http://localhost:* http://127.0.0.1:*; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";

/** What the operator should know before opening the page, from their config when there is one. */
export function testPageAdvice(config: ProviderConfig | undefined, origin: string): { ok: boolean; lines: string[] } {
  if (!config) return { ok: true, lines: ["No provider.json here, so paste your provider's address into the page."] };
  if (config.network !== "solana-devnet") return { ok: false, lines: [`${config.name} is on ${config.network}. The test page pays on devnet only; run it against a devnet config.`] };
  const lines: string[] = [];
  if (!config.budgets.enabled) lines.push('Budgets are off. Add "budgets": { "enabled": true } to provider.json and restart the provider.');
  if (!config.cors.allowOrigins.includes(origin)) lines.push(`This page's address is not in your CORS list, so your browser will block it. Add it to provider.json and restart the provider:\n  "cors": { "allowOrigins": ["${origin}"] }`);
  if (config.upstream.mock) lines.push("Mock answers are ON: the page works, but answers are canned until you switch to a real model.");
  return { ok: true, lines };
}

/** Serves the built page on 127.0.0.1 only. */
export function serveTestPage(options: { port: number; dir?: string }): Promise<Server> {
  const root = normalize(options.dir ?? TEST_PAGE_DIR);
  const server = createServer((req, res) => {
    const headers = { "content-security-policy": TEST_PAGE_CSP, "x-content-type-options": "nosniff", "referrer-policy": "no-referrer", "cache-control": "no-store" };
    if (req.method !== "GET" && req.method !== "HEAD") {
      res.writeHead(405, { ...headers, allow: "GET, HEAD" }).end();
      return;
    }
    let path: string;
    try {
      path = decodeURIComponent(new URL(req.url ?? "/", "http://localhost").pathname);
    } catch {
      res.writeHead(400, headers).end();
      return;
    }
    const file = normalize(join(root, path === "/" ? "index.html" : path));
    if (!file.startsWith(root.endsWith(sep) ? root : root + sep) || !existsSync(file) || !statSync(file).isFile()) {
      res.writeHead(404, { ...headers, "content-type": "text/plain; charset=utf-8" }).end("Not found");
      return;
    }
    res.writeHead(200, { ...headers, "content-type": TYPES[extname(file)] ?? "application/octet-stream" });
    res.end(req.method === "HEAD" ? undefined : readFileSync(file));
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port, "127.0.0.1", () => resolve(server));
  });
}
