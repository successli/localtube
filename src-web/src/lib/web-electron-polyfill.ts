import type {
  ConfirmOptions,
  ContextMenuItem,
  ElectronAPI,
  FetchInit,
  FetchResult,
  PlaybackPosition,
  SidebarData,
  SourceKind,
} from "@/electron";

const SYNC_CACHE_PREFIX = "localtube_sync_";

export function isWebMode(): boolean {
  return typeof window !== "undefined" && Boolean((window.electron as ElectronAPI | undefined)?.isWebMode);
}

async function apiJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    ...init,
    headers: {
      "Content-Type": "application/json",
      ...(init?.headers ?? {}),
    },
  });
  if (!res.ok) {
    throw new Error(`API ${res.status}: ${await res.text()}`);
  }
  return res.json() as Promise<T>;
}

function showWebContextMenu(items: ContextMenuItem[], position?: { x: number; y: number }): Promise<string | null> {
  return new Promise((resolve) => {
    const overlay = document.createElement("div");
    overlay.style.cssText =
      "position:fixed;inset:0;z-index:9999;background:rgba(0,0,0,0.2);";

    const menu = document.createElement("div");
    const x = Math.min(position?.x ?? window.innerWidth / 2 - 90, window.innerWidth - 200);
    const y = Math.min(position?.y ?? window.innerHeight / 2 - 80, window.innerHeight - 240);
    menu.style.cssText = `position:fixed;left:${Math.max(8, x)}px;top:${Math.max(8, y)}px;min-width:180px;max-width:260px;background:var(--popover,#fff);color:var(--popover-foreground,#111);border:1px solid var(--border,#e5e7eb);border-radius:8px;padding:4px;box-shadow:0 10px 30px rgba(0,0,0,0.2);font-size:14px;z-index:10000;`;

    const cleanup = (result: string | null) => {
      overlay.remove();
      resolve(result);
    };

    const flatItems: ContextMenuItem[] = [];
    for (const item of items) {
      if (item.submenu && item.submenu.length > 0) {
        flatItems.push(...item.submenu);
      } else {
        flatItems.push(item);
      }
    }

    for (const item of flatItems) {
      if (item.type === "separator") {
        const sep = document.createElement("div");
        sep.style.cssText = "height:1px;background:var(--border,#e5e7eb);margin:4px 0;";
        menu.appendChild(sep);
        continue;
      }
      const btn = document.createElement("button");
      btn.textContent = item.label ?? "";
      btn.style.cssText =
        "display:block;width:100%;text-align:left;padding:8px 10px;border:none;background:transparent;color:inherit;border-radius:6px;cursor:pointer;";
      btn.onmouseenter = () => {
        btn.style.background = "var(--accent,rgba(128,128,128,0.15))";
      };
      btn.onmouseleave = () => {
        btn.style.background = "transparent";
      };
      btn.onclick = (e) => {
        e.stopPropagation();
        const id = item.id ?? null;
        cleanup(id);
        if (id) {
          window.dispatchEvent(new CustomEvent("localtube-web-menu", { detail: id }));
        }
      };
      menu.appendChild(btn);
    }

    overlay.onclick = () => cleanup(null);
    overlay.appendChild(menu);
    document.body.appendChild(overlay);
  });
}

export function installWebElectronPolyfill() {
  if (typeof window === "undefined" || window.electron) return;

  const syncCache = new Map<string, unknown>();
  try {
    const savedTheme = localStorage.getItem(`${SYNC_CACHE_PREFIX}theme`);
    if (savedTheme) syncCache.set("theme", JSON.parse(savedTheme));
  } catch {
    // ignore
  }

  const webApi: ElectronAPI = {
    isWebMode: true,
    store: {
      async get<T>(key: string): Promise<T | undefined> {
        const data = await apiJson<{ value: T | undefined }>(`/api/store/${encodeURIComponent(key)}`);
        if (key === "theme" && data.value !== undefined) {
          syncCache.set(key, data.value);
          try {
            localStorage.setItem(`${SYNC_CACHE_PREFIX}${key}`, JSON.stringify(data.value));
          } catch {
            // ignore
          }
        }
        return data.value;
      },
      getSync<T>(key: string): T | undefined {
        if (syncCache.has(key)) return syncCache.get(key) as T;
        try {
          const raw = localStorage.getItem(`${SYNC_CACHE_PREFIX}${key}`);
          if (raw !== null) {
            const parsed = JSON.parse(raw) as T;
            syncCache.set(key, parsed);
            return parsed;
          }
        } catch {
          // ignore
        }
        return undefined;
      },
      async set(key: string, value: unknown): Promise<void> {
        syncCache.set(key, value);
        if (key === "theme" || key.endsWith("_width")) {
          try {
            localStorage.setItem(`${SYNC_CACHE_PREFIX}${key}`, JSON.stringify(value));
          } catch {
            // ignore
          }
        }
        await apiJson(`/api/store/${encodeURIComponent(key)}`, {
          method: "POST",
          body: JSON.stringify({ value }),
        });
      },
      async save(): Promise<void> {
        // persisted on set
      },
    },

    library: {
      sidebar: () => apiJson<SidebarData>("/api/library/sidebar"),
      async source<T>(kind: SourceKind, id: string): Promise<T | null> {
        const data = await apiJson<{ source: T | null }>(
          `/api/library/source/${encodeURIComponent(kind)}/${encodeURIComponent(id)}`
        );
        return data.source;
      },
      async reconcileSidebar(): Promise<boolean> {
        const data = await apiJson<{ changed: boolean }>("/api/library/reconcile-sidebar", {
          method: "POST",
        });
        return data.changed;
      },
    },

    descriptions: {
      async get(videoId: string): Promise<string | null> {
        const data = await apiJson<{ text: string | null }>(
          `/api/descriptions/${encodeURIComponent(videoId)}`
        );
        return data.text;
      },
      async put(videoId: string, text: string): Promise<void> {
        await apiJson(`/api/descriptions/${encodeURIComponent(videoId)}`, {
          method: "PUT",
          body: JSON.stringify({ text }),
        });
      },
    },

    playback: {
      async get(videoId: string): Promise<PlaybackPosition | null> {
        const data = await apiJson<{ playback: PlaybackPosition | null }>(
          `/api/playback/${encodeURIComponent(videoId)}`
        );
        return data.playback;
      },
      async put(videoId: string, position: number, duration: number): Promise<void> {
        await apiJson(`/api/playback/${encodeURIComponent(videoId)}`, {
          method: "PUT",
          body: JSON.stringify({ position, duration }),
        });
      },
      async clear(videoId: string): Promise<void> {
        await apiJson(`/api/playback/${encodeURIComponent(videoId)}`, {
          method: "DELETE",
        });
      },
    },

    youtubeCookie: {
      async get(): Promise<string> {
        const data = await apiJson<{ value: string }>("/api/cookie");
        return data.value ?? "";
      },
      async set(value: string): Promise<void> {
        await apiJson("/api/cookie", {
          method: "PUT",
          body: JSON.stringify({ value }),
        });
      },
    },

    async cacheAvatar(channelId: string, remoteUrl?: string, existing?: string): Promise<string | undefined> {
      const data = await apiJson<{ url?: string }>("/api/avatar/ensure", {
        method: "POST",
        body: JSON.stringify({ channelId, remoteUrl, existing }),
      });
      return data.url;
    },

    async fetch(url: string, init?: FetchInit): Promise<FetchResult> {
      return apiJson<FetchResult>("/api/net/fetch", {
        method: "POST",
        body: JSON.stringify({ url, init }),
      });
    },

    async fetchImageAsDataUrl(url: string): Promise<string | null> {
      const data = await apiJson<{ dataUrl: string | null }>("/api/net/fetch-image", {
        method: "POST",
        body: JSON.stringify({ url }),
      });
      return data.dataUrl;
    },

    async openUrl(url: string): Promise<void> {
      window.open(url, "_blank", "noopener,noreferrer");
    },

    async confirm(message: string, _options?: ConfirmOptions): Promise<boolean> {
      return window.confirm(message);
    },

    showContextMenu(items: ContextMenuItem[], position?: { x: number; y: number }): Promise<string | null> {
      return showWebContextMenu(items, position);
    },

    async setAlwaysOnTop(): Promise<void> {
      // no-op on web
    },

    async saveFile(content: string, defaultName: string): Promise<boolean> {
      const blob = new Blob([content], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = defaultName;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      return true;
    },

    openFile(): Promise<string | null> {
      return new Promise((resolve) => {
        const input = document.createElement("input");
        input.type = "file";
        input.accept = ".json,application/json";
        input.onchange = async () => {
          const file = input.files?.[0];
          if (!file) {
            resolve(null);
            return;
          }
          resolve(await file.text());
        };
        input.click();
      });
    },

    updater: {
      async install(): Promise<void> {
        // no-op on web
      },
    },

    onWindowFocus(cb: () => void): () => void {
      const handler = () => cb();
      window.addEventListener("focus", handler);
      return () => window.removeEventListener("focus", handler);
    },

    onMenuEvent(cb: (eventName: string, payload?: string) => void): () => void {
      const handler = (e: Event) => {
        const id = (e as CustomEvent<string>).detail;
        if (id) cb(id);
      };
      window.addEventListener("localtube-web-menu", handler);
      return () => window.removeEventListener("localtube-web-menu", handler);
    },

    onUpdateReady(): () => void {
      return () => {};
    },
  };

  window.electron = webApi;
}
