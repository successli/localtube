import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  DEFAULT_WEB_HOST,
  DEFAULT_WEB_PORT,
  LocalTubeWebServer,
  type WebServerBackend,
} from "./web-server";
import type {
  FetchInit,
  FetchResult,
  PlaybackPosition,
  SidebarChildEntry,
  SidebarData,
  SidebarItem,
  SourceKind,
  SourceMeta,
  StoredFolder,
  StoredSource,
} from "./types";

const AVATAR_URL_PREFIX = "lt-asset://avatar/";
const DESCRIPTION_LIMIT = 500;
const POSITION_LIMIT = 500;
const POSITION_MAX_AGE = 90 * 24 * 60 * 60 * 1000;

const CREDENTIALED_HOSTS = [
  "youtube.com",
  "youtubei.googleapis.com",
  "googlevideo.com",
  "google.com",
];

const CREDENTIAL_HEADERS = ["cookie", "authorization", "x-goog-authuser", "x-goog-pageid"];

const EXT_BY_MIME: Record<string, string> = {
  "image/jpeg": ".jpg",
  "image/jpg": ".jpg",
  "image/png": ".png",
  "image/webp": ".webp",
  "image/gif": ".gif",
};

function defaultDataDir(): string {
  if (process.env.LOCALTUBE_DATA_DIR) {
    return path.resolve(process.env.LOCALTUBE_DATA_DIR);
  }
  if (process.platform === "darwin") {
    return path.join(os.homedir(), "Library", "Application Support", "localtube");
  }
  return path.join(os.homedir(), ".config", "localtube");
}

function readJsonFile<T>(filePath: string, fallback: T): T {
  try {
    const raw = fs.readFileSync(filePath, "utf-8");
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function writeJsonFileAtomic(filePath: string, data: unknown) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, "\t"), "utf-8");
  fs.renameSync(tmpPath, filePath);
}

function acceptsCredentials(url: string): boolean {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "https:") return false;
    const host = parsed.hostname.toLowerCase();
    return CREDENTIALED_HOSTS.some((domain) => host === domain || host.endsWith(`.${domain}`));
  } catch {
    return false;
  }
}

function stripCredentialHeaders(
  headers: Record<string, string> | undefined
): Record<string, string> | undefined {
  if (!headers) return headers;
  const safe: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    if (CREDENTIAL_HEADERS.includes(name.toLowerCase())) continue;
    safe[name] = value;
  }
  return safe;
}

function evictOldest<T>(entries: Record<string, T>, limit: number, stamp: (value: T) => number) {
  const ids = Object.keys(entries);
  if (ids.length <= limit) return;
  ids
    .sort((a, b) => stamp(entries[a]) - stamp(entries[b]))
    .slice(0, ids.length - limit)
    .forEach((id) => delete entries[id]);
}

function createStandaloneBackend(dataDir: string): WebServerBackend {
  const appDataFile = path.join(dataDir, "app-data.json");
  const descFile = path.join(dataDir, "video-descriptions.json");
  const playbackFile = path.join(dataDir, "playback.json");
  const avatarDir = path.join(dataDir, "avatars");

  let appCache: Record<string, unknown> | null = null;
  let descriptions: Record<string, { text: string; updatedAt: number }> | null = null;
  let positions: Record<string, PlaybackPosition> | null = null;

  const loadApp = () => {
    if (!appCache) {
      appCache = readJsonFile<Record<string, unknown>>(appDataFile, {});
    }
    return appCache;
  };

  const storeGet = (key: string) => loadApp()[key];
  const storeSet = (key: string, value: unknown) => {
    const cache = loadApp();
    cache[key] = value;
    writeJsonFileAtomic(appDataFile, cache);
  };

  const KEY_BY_KIND: Record<SourceKind, string> = {
    playlist: "playlists",
    channel: "channels",
  };

  const readSources = (kind: SourceKind): StoredSource[] => {
    const raw = storeGet(KEY_BY_KIND[kind]);
    return Array.isArray(raw) ? (raw as StoredSource[]) : [];
  };

  const toMeta = (source: StoredSource): SourceMeta => ({
    id: source.id,
    title: source.title,
    thumbnail: source.thumbnail,
    lastUpdated: source.lastUpdated,
  });

  const loadDescriptions = () => {
    if (descriptions) return descriptions;
    const rawFile = readJsonFile<Record<string, unknown>>(descFile, {});
    const raw = (rawFile.videoDescriptions as Record<string, { text: string; updatedAt: number } | string> | undefined) ?? {};
    descriptions = {};
    for (const [id, value] of Object.entries(raw)) {
      descriptions[id] = typeof value === "string" ? { text: value, updatedAt: 0 } : value;
    }
    return descriptions;
  };

  const loadPositions = () => {
    if (positions) return positions;
    const rawFile = readJsonFile<Record<string, unknown>>(playbackFile, {});
    positions = (rawFile.playbackPositions as Record<string, PlaybackPosition> | undefined) ?? {};
    const cutoff = Date.now() - POSITION_MAX_AGE;
    for (const [id, entry] of Object.entries(positions)) {
      if ((entry?.updatedAt ?? 0) < cutoff) delete positions[id];
    }
    return positions;
  };

  return {
    mode: "standalone",
    avatarDir,
    storeGet,
    storeSet,
    getSidebarData(): SidebarData {
      return {
        playlists: readSources("playlist").map(toMeta),
        channels: readSources("channel").map(toMeta),
      };
    },
    getSource(kind: SourceKind, id: string): StoredSource | null {
      return readSources(kind).find((source) => source.id === id) ?? null;
    },
    reconcileSidebarOrder(): boolean {
      const order = storeGet("sidebarOrder") as SidebarItem[] | undefined;
      if (!Array.isArray(order)) return false;

      const exists: Record<SourceKind, Set<string>> = {
        playlist: new Set(readSources("playlist").map((s) => s.id)),
        channel: new Set(readSources("channel").map((s) => s.id)),
      };
      const folders = (storeGet("folders") as StoredFolder[] | undefined) ?? [];
      const folderIds = new Set(folders.map((f) => f.id));
      const placed = new Set<string>();
      const key = (entry: { type: string; id: string }) => `${entry.type}:${entry.id}`;

      const keepChild = (child: SidebarChildEntry) => {
        if (!exists[child.type]?.has(child.id) || placed.has(key(child))) return false;
        placed.add(key(child));
        return true;
      };

      const next: SidebarItem[] = [];
      const promoted: SidebarChildEntry[] = [];

      for (const entry of order) {
        if (entry.type === "folder") {
          const children = (entry.children ?? []).filter(keepChild);
          if (!folderIds.has(entry.id) || placed.has(key(entry))) {
            promoted.push(...children);
            continue;
          }
          placed.add(key(entry));
          next.push({ ...entry, children });
          continue;
        }
        if (keepChild(entry)) next.push(entry);
      }

      const firstFolder = next.findIndex((entry) => entry.type === "folder");
      const appendTop = (entries: SidebarItem[]) => {
        if (entries.length === 0) return;
        if (firstFolder === -1) next.push(...entries);
        else next.splice(firstFolder, 0, ...entries);
      };

      const missing: SidebarItem[] = [...promoted];
      for (const kind of ["playlist", "channel"] as const) {
        for (const id of exists[kind]) {
          if (placed.has(`${kind}:${id}`)) continue;
          placed.add(`${kind}:${id}`);
          missing.push({ type: kind, id });
        }
      }
      appendTop(missing);

      for (const folder of folders) {
        if (placed.has(`folder:${folder.id}`)) continue;
        placed.add(`folder:${folder.id}`);
        next.push({ type: "folder", id: folder.id, children: [] });
      }

      if (JSON.stringify(next) === JSON.stringify(order)) return false;
      storeSet("sidebarOrder", next);
      return true;
    },
    getDescription(videoId: string): string | null {
      return loadDescriptions()[videoId]?.text ?? null;
    },
    putDescription(videoId: string, text: string): void {
      if (!text) return;
      const cache = loadDescriptions();
      cache[videoId] = { text, updatedAt: Date.now() };
      evictOldest(cache, DESCRIPTION_LIMIT, (entry) => entry.updatedAt);
      writeJsonFileAtomic(descFile, { videoDescriptions: cache });
    },
    getPlaybackPosition(videoId: string): PlaybackPosition | null {
      return loadPositions()[videoId] ?? null;
    },
    putPlaybackPosition(videoId: string, position: number, duration: number): void {
      if (duration <= 0) return;
      const cache = loadPositions();
      if (position < 5 || duration - position < 10) {
        if (cache[videoId]) {
          delete cache[videoId];
          writeJsonFileAtomic(playbackFile, { playbackPositions: cache });
        }
        return;
      }
      cache[videoId] = { position, duration, updatedAt: Date.now() };
      evictOldest(cache, POSITION_LIMIT, (entry) => entry.updatedAt);
      writeJsonFileAtomic(playbackFile, { playbackPositions: cache });
    },
    clearPlaybackPosition(videoId: string): void {
      const cache = loadPositions();
      if (!cache[videoId]) return;
      delete cache[videoId];
      writeJsonFileAtomic(playbackFile, { playbackPositions: cache });
    },
    getYoutubeCookie(): string {
      const stored = storeGet("youtubeCookie");
      if (typeof stored !== "string" || !stored || stored.startsWith("enc:")) return "";
      return stored;
    },
    setYoutubeCookie(value: string): void {
      storeSet("youtubeCookie", value.trim());
    },
    async ensureAvatar(
      channelId: string,
      remoteUrl?: string,
      existing?: string
    ): Promise<string | undefined> {
      if (existing && existing.startsWith(AVATAR_URL_PREFIX)) {
        const fileName = path.basename(existing.slice(AVATAR_URL_PREFIX.length));
        if (fs.existsSync(path.join(avatarDir, fileName))) return existing;
      }
      if (!remoteUrl) return existing?.startsWith(AVATAR_URL_PREFIX) ? undefined : existing;
      try {
        const response = await fetch(remoteUrl, { redirect: "follow" });
        if (!response.ok) return undefined;
        const contentType = (response.headers.get("content-type") || "image/jpeg").split(";")[0].trim();
        const ext = EXT_BY_MIME[contentType.toLowerCase()] ?? ".jpg";
        const fileName = `${channelId.replace(/[^\w-]/g, "")}${ext}`;
        fs.mkdirSync(avatarDir, { recursive: true });
        fs.writeFileSync(path.join(avatarDir, fileName), Buffer.from(await response.arrayBuffer()));
        return `${AVATAR_URL_PREFIX}${fileName}`;
      } catch {
        return undefined;
      }
    },
    async netFetch(url: string, init?: FetchInit): Promise<FetchResult> {
      const timeoutMs = init?.timeout ?? 30000;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      const requestHeaders = acceptsCredentials(url)
        ? init?.headers
        : stripCredentialHeaders(init?.headers);

      try {
        const response = await fetch(url, {
          method: init?.method ?? "GET",
          headers: requestHeaders,
          body: init?.body,
          signal: controller.signal,
          redirect: "follow",
        });

        const body = await response.text();
        const headers: Record<string, string> = {};
        response.headers.forEach((value, key) => {
          headers[key] = value;
        });

        return {
          ok: response.ok,
          status: response.status,
          statusText: response.statusText,
          headers,
          body,
        };
      } finally {
        clearTimeout(timer);
      }
    },
    async fetchImageAsDataUrl(url: string): Promise<string | null> {
      try {
        const response = await fetch(url, { redirect: "follow" });
        if (!response.ok) return null;
        const contentType = response.headers.get("content-type") || "image/jpeg";
        const buffer = await response.arrayBuffer();
        return `data:${contentType};base64,${Buffer.from(buffer).toString("base64")}`;
      } catch {
        return null;
      }
    },
  };
}

async function main() {
  const port = Number(process.env.LOCALTUBE_PORT || DEFAULT_WEB_PORT);
  const host = process.env.LOCALTUBE_HOST || DEFAULT_WEB_HOST;
  const dataDir = defaultDataDir();
  const rootDir = process.env.LOCALTUBE_WEB_DIR
    ? path.resolve(process.env.LOCALTUBE_WEB_DIR)
    : path.join(__dirname, "../../src-web/dist");

  const backend = createStandaloneBackend(dataDir);
  const server = new LocalTubeWebServer();
  const status = await server.start({ rootDir, port, host, backend });

  console.log(`[localtube-server] listening on http://${status.host}:${status.port}`);
  console.log(`[localtube-server] dataDir: ${dataDir}`);
  console.log(`[localtube-server] webDir:  ${rootDir}`);

  const shutdown = async () => {
    console.log("[localtube-server] shutting down...");
    await server.stop();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main().catch((err) => {
  console.error("[localtube-server] fatal:", err);
  process.exit(1);
});
