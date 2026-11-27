import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import type {
  FetchInit,
  FetchResult,
  PlaybackPosition,
  SidebarData,
  SourceKind,
  StoredSource,
  WebServerStatus,
} from "./types";

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".map": "application/json; charset=utf-8",
};

const AVATAR_SCHEME_PREFIX = "lt-asset://avatar/";
const WEB_AVATAR_PREFIX = "/avatars/";
const MAX_BODY_BYTES = 32 * 1024 * 1024;

export interface WebServerBackend {
  mode: "electron" | "standalone";
  avatarDir: string;
  storeGet(key: string): unknown;
  storeSet(key: string, value: unknown): void;
  getSidebarData(): SidebarData;
  getSource(kind: SourceKind, id: string): StoredSource | null;
  reconcileSidebarOrder(): boolean;
  getDescription(videoId: string): string | null;
  putDescription(videoId: string, text: string): void;
  getPlaybackPosition(videoId: string): PlaybackPosition | null;
  putPlaybackPosition(videoId: string, position: number, duration: number): void;
  clearPlaybackPosition(videoId: string): void;
  getYoutubeCookie(): string;
  setYoutubeCookie(value: string): Promise<void> | void;
  ensureAvatar(channelId: string, remoteUrl?: string, existing?: string): Promise<string | undefined>;
  netFetch(url: string, init?: FetchInit): Promise<FetchResult>;
  fetchImageAsDataUrl(url: string): Promise<string | null>;
}

export interface WebServerOptions {
  rootDir: string;
  port?: number;
  host?: string;
  backend: WebServerBackend;
}

export const DEFAULT_WEB_PORT = 8792;
export const DEFAULT_WEB_HOST = "0.0.0.0";

function rewriteAvatarsForWeb<T>(value: T): T {
  if (typeof value === "string") {
    if (value.startsWith(AVATAR_SCHEME_PREFIX)) {
      return `${WEB_AVATAR_PREFIX}${value.slice(AVATAR_SCHEME_PREFIX.length)}` as unknown as T;
    }
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => rewriteAvatarsForWeb(item)) as unknown as T;
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = rewriteAvatarsForWeb(v);
    }
    return out as T;
  }
  return value;
}

function rewriteAvatarsForStore<T>(value: T): T {
  if (typeof value === "string") {
    if (value.startsWith(WEB_AVATAR_PREFIX)) {
      return `${AVATAR_SCHEME_PREFIX}${value.slice(WEB_AVATAR_PREFIX.length)}` as unknown as T;
    }
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => rewriteAvatarsForStore(item)) as unknown as T;
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = rewriteAvatarsForStore(v);
    }
    return out as T;
  }
  return value;
}

function readJsonBody(req: http.IncomingMessage): Promise<any> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        req.destroy();
        reject(new Error("Payload too large"));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (chunks.length === 0) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf-8")));
      } catch (err) {
        reject(err);
      }
    });
    req.on("error", reject);
  });
}

function sendJson(res: http.ServerResponse, status: number, payload: unknown) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(body);
}

function listLocalUrls(port: number): string[] {
  const urls = [`http://localhost:${port}`];
  const ifaces = os.networkInterfaces();
  for (const entries of Object.values(ifaces)) {
    for (const entry of entries ?? []) {
      if (entry.family === "IPv4" && !entry.internal) {
        urls.push(`http://${entry.address}:${port}`);
      }
    }
  }
  return Array.from(new Set(urls));
}

export class LocalTubeWebServer {
  private server: http.Server | null = null;
  private runningPort = DEFAULT_WEB_PORT;
  private runningHost = DEFAULT_WEB_HOST;
  private options: WebServerOptions | null = null;

  getStatus(): WebServerStatus {
    const running = this.server !== null && this.server.listening;
    return {
      running,
      port: this.runningPort,
      host: this.runningHost,
      urls: running ? listLocalUrls(this.runningPort) : [],
    };
  }

  async start(options: WebServerOptions): Promise<WebServerStatus> {
    if (this.server && this.server.listening) {
      return this.getStatus();
    }
    this.options = options;
    const port = options.port ?? DEFAULT_WEB_PORT;
    const host = options.host ?? DEFAULT_WEB_HOST;
    this.runningPort = port;
    this.runningHost = host;

    const rootDir = path.resolve(options.rootDir);
    const { backend } = options;

    const server = http.createServer(async (req, res) => {
      try {
        const method = req.method || "GET";
        const parsedUrl = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
        const pathname = decodeURIComponent(parsedUrl.pathname);

        // API routes
        if (pathname.startsWith("/api/")) {
          await this.handleApi(method, pathname, req, res, backend);
          return;
        }

        // Cached channel avatars
        if (pathname.startsWith(WEB_AVATAR_PREFIX)) {
          const fileName = path.basename(pathname.slice(WEB_AVATAR_PREFIX.length));
          const avatarPath = path.join(backend.avatarDir, fileName);
          if (!avatarPath.startsWith(path.resolve(backend.avatarDir))) {
            res.writeHead(403);
            res.end("Forbidden");
            return;
          }
          fs.readFile(avatarPath, (err, data) => {
            if (err) {
              res.writeHead(404);
              res.end("Not found");
              return;
            }
            const ext = path.extname(fileName).toLowerCase();
            res.writeHead(200, {
              "Content-Type": MIME_TYPES[ext] || "image/jpeg",
              "Cache-Control": "public, max-age=3600",
            });
            res.end(data);
          });
          return;
        }

        // Static SPA files
        const safePath = path.normalize(pathname).replace(/^([/\\])+/, "");
        let filePath = path.join(rootDir, safePath);
        if (!filePath.startsWith(rootDir)) {
          res.writeHead(403);
          res.end("Forbidden");
          return;
        }

        fs.stat(filePath, (err, stat) => {
          if (err || stat.isDirectory()) {
            filePath = path.join(rootDir, "index.html");
          }
          fs.readFile(filePath, (readErr, data) => {
            if (readErr) {
              res.writeHead(404);
              res.end("Not found");
              return;
            }
            const ext = path.extname(filePath).toLowerCase();
            res.writeHead(200, {
              "Content-Type": MIME_TYPES[ext] || "application/octet-stream",
              ...(ext === ".html" ? { "Cache-Control": "no-cache" } : { "Cache-Control": "public, max-age=31536000, immutable" }),
            });
            res.end(data);
          });
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (!res.headersSent) {
          sendJson(res, 500, { error: message });
        }
      }
    });

    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, host, () => {
        server.removeListener("error", reject);
        resolve();
      });
    });

    this.server = server;
    return this.getStatus();
  }

  async stop(): Promise<WebServerStatus> {
    if (!this.server) return this.getStatus();
    const srv = this.server;
    this.server = null;
    await new Promise<void>((resolve) => {
      srv.close(() => resolve());
      srv.closeAllConnections?.();
    });
    return this.getStatus();
  }

  private async handleApi(
    method: string,
    pathname: string,
    req: http.IncomingMessage,
    res: http.ServerResponse,
    backend: WebServerBackend
  ) {
    // GET /api/health
    if (method === "GET" && pathname === "/api/health") {
      sendJson(res, 200, {
        ok: true,
        app: "LocalTube",
        mode: backend.mode,
        port: this.runningPort,
      });
      return;
    }

    // GET /api/bootstrap
    if (method === "GET" && pathname === "/api/bootstrap") {
      sendJson(res, 200, {
        theme: backend.storeGet("theme") ?? "system",
        sidebar_width: backend.storeGet("sidebar_width"),
        "right-sidebar_width": backend.storeGet("right-sidebar_width"),
        mode: backend.mode,
      });
      return;
    }

    // GET / POST /api/store/:key
    if (pathname.startsWith("/api/store/")) {
      const key = decodeURIComponent(pathname.slice("/api/store/".length));
      if (!key) {
        sendJson(res, 400, { error: "Missing key" });
        return;
      }
      if (method === "GET") {
        const raw = backend.storeGet(key);
        sendJson(res, 200, { value: rewriteAvatarsForWeb(raw) });
        return;
      }
      if (method === "POST" || method === "PUT") {
        const body = await readJsonBody(req);
        backend.storeSet(key, rewriteAvatarsForStore(body.value));
        sendJson(res, 200, { ok: true });
        return;
      }
    }

    // GET /api/library/sidebar
    if (method === "GET" && pathname === "/api/library/sidebar") {
      sendJson(res, 200, rewriteAvatarsForWeb(backend.getSidebarData()));
      return;
    }

    // GET /api/library/source/:kind/:id
    if (method === "GET" && pathname.startsWith("/api/library/source/")) {
      const rest = pathname.slice("/api/library/source/".length);
      const slash = rest.indexOf("/");
      if (slash === -1) {
        sendJson(res, 400, { error: "Invalid source path" });
        return;
      }
      const kind = rest.slice(0, slash) as SourceKind;
      const id = decodeURIComponent(rest.slice(slash + 1));
      if (kind !== "channel" && kind !== "playlist") {
        sendJson(res, 400, { error: "Invalid source kind" });
        return;
      }
      sendJson(res, 200, { source: rewriteAvatarsForWeb(backend.getSource(kind, id)) });
      return;
    }

    // POST /api/library/reconcile-sidebar
    if (method === "POST" && pathname === "/api/library/reconcile-sidebar") {
      sendJson(res, 200, { changed: backend.reconcileSidebarOrder() });
      return;
    }

    // GET / PUT /api/descriptions/:videoId
    if (pathname.startsWith("/api/descriptions/")) {
      const videoId = decodeURIComponent(pathname.slice("/api/descriptions/".length));
      if (method === "GET") {
        sendJson(res, 200, { text: backend.getDescription(videoId) });
        return;
      }
      if (method === "PUT" || method === "POST") {
        const body = await readJsonBody(req);
        backend.putDescription(videoId, String(body.text ?? ""));
        sendJson(res, 200, { ok: true });
        return;
      }
    }

    // GET / PUT / DELETE /api/playback/:videoId
    if (pathname.startsWith("/api/playback/")) {
      const videoId = decodeURIComponent(pathname.slice("/api/playback/".length));
      if (method === "GET") {
        sendJson(res, 200, { playback: backend.getPlaybackPosition(videoId) });
        return;
      }
      if (method === "PUT" || method === "POST") {
        const body = await readJsonBody(req);
        backend.putPlaybackPosition(videoId, Number(body.position ?? 0), Number(body.duration ?? 0));
        sendJson(res, 200, { ok: true });
        return;
      }
      if (method === "DELETE") {
        backend.clearPlaybackPosition(videoId);
        sendJson(res, 200, { ok: true });
        return;
      }
    }

    // GET / PUT /api/cookie
    if (pathname === "/api/cookie") {
      if (method === "GET") {
        sendJson(res, 200, { value: backend.getYoutubeCookie() });
        return;
      }
      if (method === "PUT" || method === "POST") {
        const body = await readJsonBody(req);
        await backend.setYoutubeCookie(String(body.value ?? ""));
        sendJson(res, 200, { ok: true });
        return;
      }
    }

    // POST /api/avatar/ensure
    if (method === "POST" && pathname === "/api/avatar/ensure") {
      const body = await readJsonBody(req);
      const existing = typeof body.existing === "string" ? rewriteAvatarsForStore(body.existing) : undefined;
      const result = await backend.ensureAvatar(String(body.channelId ?? ""), body.remoteUrl, existing);
      sendJson(res, 200, { url: rewriteAvatarsForWeb(result) });
      return;
    }

    // POST /api/net/fetch
    if (method === "POST" && pathname === "/api/net/fetch") {
      const body = await readJsonBody(req);
      const result = await backend.netFetch(String(body.url ?? ""), body.init);
      sendJson(res, 200, result);
      return;
    }

    // POST /api/net/fetch-image
    if (method === "POST" && pathname === "/api/net/fetch-image") {
      const body = await readJsonBody(req);
      const dataUrl = await backend.fetchImageAsDataUrl(String(body.url ?? ""));
      sendJson(res, 200, { dataUrl });
      return;
    }

    sendJson(res, 404, { error: `Unknown API route: ${method} ${pathname}` });
  }
}

export const sharedWebServer = new LocalTubeWebServer();
