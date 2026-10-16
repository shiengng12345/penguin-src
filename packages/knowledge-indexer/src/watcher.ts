import chokidar, { type FSWatcher } from "chokidar";
import type { KnowledgeStore } from "@penguin/knowledge-core";
import { assertOwnedRepository, ownedRepositoryRoots } from "@penguin/knowledge-core";
import { indexRepo, type IndexReport } from "./pipeline.js";

export interface WatcherStatus {
  watching: boolean;
  queued: number;
  runs: number;
  lastIndexedAt: string | null;
  lastError: string | null;
}

export interface WatcherHandle {
  stop(): Promise<void>;
  status(): WatcherStatus;
  // Test seam: resolves after the next debounced index run settles.
  whenIdle(): Promise<void>;
}

// Live incremental indexing: watch the repo, debounce bursts, run an
// incremental indexRepo per settle (§6.3). Started via `penguin watch <path>`
// — the app spawns that as a long-running child process (never waited on,
// killed on toggle-off/app-exit) rather than embedding chokidar in the Rust
// side, so CLI/MCP/app share the exact same indexing code path (§8.3).
// Ignored dirs mirror the walk filter.
export function startWatcher(input: {
  store: KnowledgeStore;
  rootPath: string;
  debounceMs?: number;
  onRun?: (report: IndexReport) => void;
}): WatcherHandle {
  assertOwnedRepository(input.rootPath);
  const owned = ownedRepositoryRoots() !== null;
  // 500ms: long enough to coalesce an editor save burst (format-on-save,
  // multi-file refactor writes land within ~100-300ms), short enough that an
  // agent asking about code it just wrote gets a fresh graph. The old 2s
  // default was the single largest contributor to "edit → stale answer".
  const debounceMs = input.debounceMs ?? 500;
  const status: WatcherStatus = { watching: false, queued: 0, runs: 0, lastIndexedAt: null, lastError: null };

  let timer: ReturnType<typeof setTimeout> | null = null;
  let running = false;
  let stopped = false;
  let idleResolvers: Array<() => void> = [];

  function settleIdle() {
    const r = idleResolvers;
    idleResolvers = [];
    for (const res of r) res();
  }

  async function runOnce(): Promise<void> {
    if (stopped) return;
    if (running) {
      // coalesce: a run in flight; schedule one more pass after it
      status.queued = 1;
      return;
    }
    running = true;
    status.queued = 0;
    try {
      const report = await indexRepo({ store: input.store, rootPath: input.rootPath, mode: "incremental" });
      status.runs += 1;
      status.lastIndexedAt = new Date().toISOString();
      input.onRun?.(report);
    } catch (e) {
      status.lastError = (e as Error).message;
    } finally {
      running = false;
      if (!stopped && status.queued > 0) {
        await runOnce();
      } else {
        settleIdle();
      }
    }
  }

  function schedule() {
    if (stopped) return;
    status.queued = 1;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      void runOnce();
    }, debounceMs);
  }

  const watcher: FSWatcher = chokidar.watch(input.rootPath, {
    ignored: (p: string) => /(^|[/\\])(\.git|node_modules|target|dist|build|\.pnpm-store|\.npm)([/\\]|$)/.test(p)
      || /(^|[/\\])\.yarn[/\\](cache|unplugged)([/\\]|$)/.test(p)
      || /(^|[/\\])\.bun[/\\]install[/\\]cache([/\\]|$)/.test(p),
    ignoreInitial: true,
    persistent: true,
    ...(owned ? { followSymlinks: false } : {}),
  });
  watcher.on("all", schedule);
  watcher.on("ready", () => {
    if (!stopped) status.watching = true;
  });
  watcher.on("error", error => { status.lastError = String(error); status.watching = false; });

  return {
    status: () => ({ ...status }),
    whenIdle: () =>
      new Promise<void>((resolve) => {
        if (!running && !timer && status.queued === 0) resolve();
        else idleResolvers.push(resolve);
      }),
    stop: async () => {
      stopped = true;
      if (timer) clearTimeout(timer);
      timer = null;
      status.queued = 0;
      status.watching = false;
      await watcher.close();
      if (running) await new Promise<void>(resolve => idleResolvers.push(resolve));
      settleIdle();
    },
  };
}
