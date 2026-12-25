import { watch, type FSWatcher } from "node:fs";

export interface CaptureSchedulerOptions {
  activeIntervalMs: number;
  debounceMs: number;
  onTrigger: (sessionKey: string, reason: "active-interval" | "file-change") => Promise<void>;
  enableFsWatch?: boolean;
}

interface SessionSchedule {
  sessionKey: string;
  worktreePath: string | null;
  activeTurnTimer: ReturnType<typeof setInterval> | null;
  debounceTimer: ReturnType<typeof setTimeout> | null;
  deadlineTimer: ReturnType<typeof setTimeout> | null;
  watcher: FSWatcher | null;
  running: boolean;
  dirty: boolean;
}

/**
 * Per-session capture scheduler with:
 * - Active turn periodic timer (default 15s)
 * - File-change debounce (default 3s) capped by a hard max deadline (default 15s)
 * - In-flight coalescing (dirty flag triggers one follow-up pass, never concurrent scans)
 */
export class CaptureScheduler {
  private activeIntervalMs: number;
  private debounceMs: number;
  private readonly onTrigger: CaptureSchedulerOptions["onTrigger"];
  private readonly enableFsWatch: boolean;
  private readonly sessions = new Map<string, SessionSchedule>();
  private readonly worktreeMutexes = new Map<string, Promise<void>>();
  private disposed = false;

  constructor(options: CaptureSchedulerOptions) {
    this.activeIntervalMs = Math.max(100, options.activeIntervalMs);
    this.debounceMs = Math.max(50, options.debounceMs);
    this.onTrigger = options.onTrigger;
    this.enableFsWatch = options.enableFsWatch ?? true;
  }

  updateIntervals(activeIntervalMs: number, debounceMs: number): void {
    this.activeIntervalMs = Math.max(100, activeIntervalMs);
    this.debounceMs = Math.max(50, debounceMs);
  }

  /**
   * Serializes Git capture operations per physical worktree path.
   */
  async withWorktreeLock<T>(worktreePath: string, fn: () => Promise<T>): Promise<T> {
    const key = worktreePath.toLowerCase();
    const prev = this.worktreeMutexes.get(key) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((r) => {
      release = r;
    });
    this.worktreeMutexes.set(key, next);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.worktreeMutexes.get(key) === next) {
        this.worktreeMutexes.delete(key);
      }
    }
  }

  private getOrCreate(sessionKey: string, worktreePath: string | null): SessionSchedule {
    let sched = this.sessions.get(sessionKey);
    if (!sched) {
      sched = {
        sessionKey,
        worktreePath,
        activeTurnTimer: null,
        debounceTimer: null,
        deadlineTimer: null,
        watcher: null,
        running: false,
        dirty: false,
      };
      this.sessions.set(sessionKey, sched);
    } else if (worktreePath && !sched.worktreePath) {
      sched.worktreePath = worktreePath;
    }
    return sched;
  }

  startActiveTurn(sessionKey: string, worktreePath: string | null): void {
    if (this.disposed) return;
    const sched = this.getOrCreate(sessionKey, worktreePath);
    if (!sched.activeTurnTimer) {
      sched.activeTurnTimer = setInterval(() => {
        void this.fire(sessionKey, "active-interval");
      }, this.activeIntervalMs);
    }
    this.ensureWatcher(sched);
  }

  stopActiveTurn(sessionKey: string): void {
    const sched = this.sessions.get(sessionKey);
    if (!sched) return;
    if (sched.activeTurnTimer) {
      clearInterval(sched.activeTurnTimer);
      sched.activeTurnTimer = null;
    }
  }

  /**
   * Schedules a debounced code checkpoint (3s quiet window, bounded by 15s max deadline).
   */
  notifyFileActivity(sessionKey: string, worktreePath: string | null = null): void {
    if (this.disposed) return;
    const sched = this.getOrCreate(sessionKey, worktreePath);

    if (sched.debounceTimer) {
      clearTimeout(sched.debounceTimer);
    }
    sched.debounceTimer = setTimeout(() => {
      this.clearFileTimers(sched);
      void this.fire(sessionKey, "file-change");
    }, this.debounceMs);

    if (!sched.deadlineTimer) {
      sched.deadlineTimer = setTimeout(() => {
        this.clearFileTimers(sched);
        void this.fire(sessionKey, "file-change");
      }, this.activeIntervalMs);
    }
  }

  private clearFileTimers(sched: SessionSchedule): void {
    if (sched.debounceTimer) {
      clearTimeout(sched.debounceTimer);
      sched.debounceTimer = null;
    }
    if (sched.deadlineTimer) {
      clearTimeout(sched.deadlineTimer);
      sched.deadlineTimer = null;
    }
  }

  private ensureWatcher(sched: SessionSchedule): void {
    if (!this.enableFsWatch || sched.watcher || !sched.worktreePath) return;
    try {
      const watcher = watch(
        sched.worktreePath,
        { recursive: process.platform === "darwin" || process.platform === "win32" },
        (_event, filename) => {
          if (typeof filename === "string" && /(?:^|[\\/])\.git(?:[\\/]|$)/.test(filename)) {
            return;
          }
          this.notifyFileActivity(sched.sessionKey, sched.worktreePath);
        },
      );
      watcher.on("error", () => {
        // Watcher is a best-effort hint; ignore OS watch limits safely.
        try {
          watcher.close();
        } catch {
          // Ignore.
        }
        if (sched.watcher === watcher) sched.watcher = null;
      });
      sched.watcher = watcher;
    } catch {
      // Directory may not support recursive watch; periodic capture still covers it.
    }
  }

  private async fire(sessionKey: string, reason: "active-interval" | "file-change"): Promise<void> {
    if (this.disposed) return;
    const sched = this.sessions.get(sessionKey);
    if (!sched) return;
    if (sched.running) {
      sched.dirty = true;
      return;
    }

    sched.running = true;
    try {
      await this.onTrigger(sessionKey, reason);
    } catch {
      // Individual trigger errors are tracked by runtime status, never crash scheduler.
    } finally {
      sched.running = false;
      if (sched.dirty && !this.disposed && this.sessions.has(sessionKey)) {
        sched.dirty = false;
        void this.fire(sessionKey, reason);
      }
    }
  }

  closeSession(sessionKey: string): void {
    const sched = this.sessions.get(sessionKey);
    if (!sched) return;
    if (sched.activeTurnTimer) clearInterval(sched.activeTurnTimer);
    this.clearFileTimers(sched);
    if (sched.watcher) {
      try {
        sched.watcher.close();
      } catch {
        // Ignore.
      }
    }
    this.sessions.delete(sessionKey);
  }

  dispose(): void {
    this.disposed = true;
    for (const key of [...this.sessions.keys()]) {
      this.closeSession(key);
    }
  }
}
