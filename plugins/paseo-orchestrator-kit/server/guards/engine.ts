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
import type { StateStore } from "../state-store";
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
  onAuditChanged?: () => void;
}

export class GuardrailsEngine {
  private readonly getSettings: () => OrchestratorSettings;
  private readonly store: StateStore;
  private readonly notifications: PluginNotifications;
  private readonly now: () => number;
  private readonly resolveBranch: BranchResolver;
  private readonly onAuditChanged?: () => void;
  private readonly permissionCoordinator: PermissionGuardCoordinator;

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
      .flatMap((t) => parseShellSegments(t.command));

    // Check secret rules first, then git rules
    const secretMatch = evaluateSecretTargets(targets, segments, settings);
    if (secretMatch) {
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
    if (gitMatch) {
      return gitMatch;
    }

    return null;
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
      return;
    }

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
    this.onAuditChanged?.();

    if (settings.guards.notify) {
      await sendSanitizedGuardNotification(
        this.notifications,
        match.rule,
        "launch-rejected",
        `guard-terminal-${entry.id}`,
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
      return;
    }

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
    this.onAuditChanged?.();

    if (settings.guards.notify) {
      await sendSanitizedGuardNotification(
        this.notifications,
        match.rule,
        "launch-rejected",
        `guard-command-${entry.id}`,
      );
    }

    throw new Error(
      `Command execution rejected by Orchestrator Kit guardrail (${match.rule}).`,
    );
  }
}
