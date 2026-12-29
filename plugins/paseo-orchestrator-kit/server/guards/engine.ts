import type { PaseoApi } from "@getpaseo/client";
import type {
  PluginCommandRunRequest,
  PluginHookAgent,
  PluginNotifications,
  PluginTerminalCreateRequest,
} from "@getpaseo/plugin/server";
import type {
  AgentPermissionRequest,
  AgentPermissionResponse,
} from "@getpaseo/protocol/agent-types";
import type { GuardReasonCode, GuardRuleName } from "../../shared/guardrails";
import type { OrchestratorSettings } from "../../shared/settings";
import { resolveWorkspaceInfo } from "../sdk-adapter";
import { StateStoreError, type StateStore } from "../state-store";
import {
  recordSanitizedAudit,
  sendSanitizedGuardNotification,
} from "./audit";
import {
  defaultGitBranchResolver,
  evaluateGitSegments,
  type BranchResolver,
} from "./git";
import {
  normalizeCommandRunRequest,
  normalizePermissionRequest,
  normalizeTerminalCreateRequest,
  parseArgvSegments,
  parseShellSegments,
  type InspectionTarget,
} from "./normalize";
import { PermissionGuardCoordinator } from "./permissions";
import { evaluateSecretTargets } from "./secrets";

export interface GuardEvaluationMatch {
  rule: GuardRuleName;
  reasonCode: GuardReasonCode;
  mode: "audit-only" | "deny";
}

export interface GuardrailsEngineDeps {
  getSettings: () => OrchestratorSettings;
  store: StateStore;
  notifications: PluginNotifications;
  now?: () => number;
  resolveBranch?: BranchResolver;
  pendingDenialTtlMs?: number;
  onAuditChanged?: () => void;
}

export class GuardrailsEngine {
  private readonly getSettings: () => OrchestratorSettings;
  private readonly store: StateStore;
  private readonly notifications: PluginNotifications;
  private readonly now: () => number;
  private readonly resolveBranch: BranchResolver;
  private readonly onAuditChanged?: () => void;
  readonly permissionCoordinator: PermissionGuardCoordinator;

  constructor(deps: GuardrailsEngineDeps) {
    this.getSettings = deps.getSettings;
    this.store = deps.store;
    this.notifications = deps.notifications;
    this.now = deps.now ?? (() => Date.now());
    this.resolveBranch = deps.resolveBranch ?? defaultGitBranchResolver;
    this.onAuditChanged = deps.onAuditChanged;
    this.permissionCoordinator = new PermissionGuardCoordinator({
      store: deps.store,
      notifications: deps.notifications,
      now: this.now,
      pendingDenialTtlMs: deps.pendingDenialTtlMs,
      onAuditChanged: deps.onAuditChanged,
    });
  }

  private async evaluateTargets(
    targets: readonly InspectionTarget[],
    settings: OrchestratorSettings,
    context: {
      cwd?: string;
      branchHint?: string | null;
      signal?: AbortSignal;
    },
  ): Promise<GuardEvaluationMatch | null> {
    if (!settings.guards.enabled || targets.length === 0) {
      return null;
    }

    const segments = targets
      .filter(
        (t): t is Extract<InspectionTarget, { kind: "shell" }> =>
          t.kind === "shell",
      )
      .flatMap((t) =>
        t.argv && t.argv.length > 0
          ? parseArgvSegments(t.argv)
          : parseShellSegments(t.command),
      );

    // Evaluate secret rules first; only short-circuit immediately on a `deny` match
    // so an `audit-only` secret match can never suppress a `deny`-mode Git rule in compound commands.
    const secretMatch = evaluateSecretTargets(targets, segments, settings);
    if (secretMatch?.mode === "deny") {
      return secretMatch;
    }

    const shellCwd =
      targets.find(
        (t): t is Extract<InspectionTarget, { kind: "shell" }> =>
          t.kind === "shell" && Boolean(t.cwd),
      )?.cwd ?? context.cwd;

    const gitMatch = await evaluateGitSegments(segments, settings, {
      cwd: shellCwd,
      branchHint: context.branchHint,
      signal: context.signal,
      resolveBranch: this.resolveBranch,
    });
    if (gitMatch?.mode === "deny") {
      return gitMatch;
    }

    return secretMatch ?? gitMatch ?? null;
  }

  async onPermissionBefore(
    agent: PluginHookAgent,
    request: AgentPermissionRequest,
    paseo: PaseoApi,
    signal?: AbortSignal,
  ): Promise<void> {
    const settings = this.getSettings();
    if (!settings.guards.enabled) return;
    if (request.kind !== "tool") return;

    const targets = normalizePermissionRequest(request, agent.cwd);
    if (targets.length === 0) return;

    const ws = await resolveWorkspaceInfo(paseo, agent.workspaceId);
    const match = await this.evaluateTargets(targets, settings, {
      cwd: agent.cwd || ws.cwd,
      branchHint: ws.branch,
      signal,
    });
    if (!match) return;

    await this.permissionCoordinator.handlePermissionBefore(
      agent,
      request,
      match,
      settings,
      paseo,
    );
  }

  async onPermissionAfter(
    agent: PluginHookAgent,
    requestId: string,
    resolution: AgentPermissionResponse,
  ): Promise<void> {
    await this.permissionCoordinator.handlePermissionAfter(
      agent,
      requestId,
      resolution,
    );
  }

  async onTerminalCreateBefore(
    request: PluginTerminalCreateRequest,
    paseo: PaseoApi,
    signal?: AbortSignal,
  ): Promise<void> {
    const settings = this.getSettings();
    if (!settings.guards.enabled) return;

    const targets = normalizeTerminalCreateRequest(request);
    if (targets.length === 0) return;

    const ws = await resolveWorkspaceInfo(paseo, request.workspaceId);
    const match = await this.evaluateTargets(targets, settings, {
      cwd: request.cwd || ws.cwd,
      branchHint: ws.branch,
      signal,
    });
    if (!match) return;

    if (match.mode === "audit-only") {
      try {
        await recordSanitizedAudit(
          this.store,
          {
            rule: match.rule,
            source: "terminal",
            mode: "audit-only",
            outcome: "observed",
            reasonCode: match.reasonCode,
            workspaceId: request.workspaceId,
          },
          this.now(),
        );
        this.onAuditChanged?.();
      } catch (err) {
        // Never allow a corrupt/locked state file to turn audit-only into a hard launch block
        if (!(err instanceof StateStoreError)) throw err;
      }
      return;
    }

    let entryId = "unpersisted";
    try {
      const entry = await recordSanitizedAudit(
        this.store,
        {
          rule: match.rule,
          source: "terminal",
          mode: "deny",
          outcome: "launch-rejected",
          reasonCode: match.reasonCode,
          workspaceId: request.workspaceId,
        },
        this.now(),
      );
      entryId = entry.id;
      this.onAuditChanged?.();
    } catch (err) {
      if (!(err instanceof StateStoreError)) throw err;
    }

    if (settings.guards.notify) {
      await sendSanitizedGuardNotification(
        this.notifications,
        match.rule,
        "launch-rejected",
        `guard-terminal-${entryId}`,
      );
    }

    throw new Error(
      `Terminal launch rejected by Orchestrator Kit guardrail (${match.rule}).`,
    );
  }

  async onCommandRunBefore(
    request: PluginCommandRunRequest,
    paseo: PaseoApi,
    signal?: AbortSignal,
  ): Promise<void> {
    const settings = this.getSettings();
    if (!settings.guards.enabled) return;

    const targets = normalizeCommandRunRequest(request);
    if (targets.length === 0) return;

    const ws = await resolveWorkspaceInfo(paseo, request.workspaceId);
    const match = await this.evaluateTargets(targets, settings, {
      cwd: request.cwd || ws.cwd,
      branchHint: ws.branch,
      signal,
    });
    if (!match) return;

    if (match.mode === "audit-only") {
      try {
        await recordSanitizedAudit(
          this.store,
          {
            rule: match.rule,
            source: "command",
            mode: "audit-only",
            outcome: "observed",
            reasonCode: match.reasonCode,
            workspaceId: request.workspaceId,
          },
          this.now(),
        );
        this.onAuditChanged?.();
      } catch (err) {
        if (!(err instanceof StateStoreError)) throw err;
      }
      return;
    }

    let entryId = "unpersisted";
    try {
      const entry = await recordSanitizedAudit(
        this.store,
        {
          rule: match.rule,
          source: "command",
          mode: "deny",
          outcome: "launch-rejected",
          reasonCode: match.reasonCode,
          workspaceId: request.workspaceId,
        },
        this.now(),
      );
      entryId = entry.id;
      this.onAuditChanged?.();
    } catch (err) {
      if (!(err instanceof StateStoreError)) throw err;
    }

    if (settings.guards.notify) {
      await sendSanitizedGuardNotification(
        this.notifications,
        match.rule,
        "launch-rejected",
        `guard-command-${entryId}`,
      );
    }

    throw new Error(
      `Command execution rejected by Orchestrator Kit guardrail (${match.rule}).`,
    );
  }
}
