import type { PluginTheme } from "@getpaseo/plugin";
import type { SyncBadgeStatus } from "../shared/schemas";

export function formatRelativeAge(isoTimestamp: string): string {
  const diffSec = Math.max(0, Math.floor((Date.now() - Date.parse(isoTimestamp)) / 1000));
  if (diffSec < 60) return "just now";
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  return `${days}d ago`;
}

export function badgeLabel(status: SyncBadgeStatus): string {
  switch (status) {
    case "synced":
      return "Synced";
    case "pending_upload":
      return "Pending";
    case "filtered":
      return "Filtered";
    case "blocked":
      return "Blocked";
    case "diverged":
      return "Diverged";
  }
}

export function badgeColor(status: SyncBadgeStatus, theme: PluginTheme): string {
  switch (status) {
    case "synced":
      return theme.colors.statusSuccess;
    case "pending_upload":
      return theme.colors.accent;
    case "filtered":
      return theme.colors.statusWarning;
    case "blocked":
    case "diverged":
      return theme.colors.statusDanger;
  }
}

/** Pure client-safe UUID v4 generator (no `node:crypto` or DOM dependency). */
export function generateClientUuidV4(): string {
  const bytes = new Uint8Array(16);
  for (let i = 0; i < 16; i += 1) {
    bytes[i] = Math.floor(Math.random() * 256);
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
