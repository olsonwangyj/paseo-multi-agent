import type { PluginSettings } from "@getpaseo/plugin/server";
import {
  DEFAULT_SETTINGS,
  settingsSchema,
  type OrchestratorSettings,
} from "../shared/settings";

export class SettingsManager {
  private current: OrchestratorSettings = DEFAULT_SETTINGS;
  private readonly listeners = new Set<(next: OrchestratorSettings) => void>();
  private unsubscribe: (() => void) | null = null;
  private receivedLiveUpdate = false;
  private disposed = false;

  get(): OrchestratorSettings {
    return this.current;
  }

  set(next: OrchestratorSettings): void {
    this.current = next;
    for (const listener of this.listeners) {
      listener(this.current);
    }
  }

  onChange(listener: (next: OrchestratorSettings) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  attach(handle: PluginSettings<typeof settingsSchema>): void {
    this.unsubscribe = handle.subscribe((state) => {
      if (this.disposed) return;
      this.receivedLiveUpdate = true;
      if (state.status === "ready") {
        this.set(state.values);
      }
    });

    void handle
      .read()
      .then((state) => {
        if (this.disposed || this.receivedLiveUpdate) return;
        if (state.status === "ready") {
          this.set(state.values);
        }
      })
      .catch(() => {
        // Keep safe DEFAULT_SETTINGS if initial read fails
      });
  }

  dispose(): void {
    this.disposed = true;
    if (this.unsubscribe) {
      try {
        this.unsubscribe();
      } catch {
        // Ignore cleanup errors
      }
      this.unsubscribe = null;
    }
    this.listeners.clear();
  }
}
