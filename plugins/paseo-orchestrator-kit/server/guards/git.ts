import { execCommand } from "@getpaseo/plugin/server";
import type { GuardReasonCode, GuardRuleName } from "../../shared/guardrails";
import type { GuardRuleMode, OrchestratorSettings } from "../../shared/settings";
import type { ParsedCommandSegment } from "./normalize";

export interface GitGuardMatch {
  rule: Extract<GuardRuleName, "force-push" | "force-with-lease" | "hard-reset">;
  reasonCode: Extract<
    GuardReasonCode,
    | "git_force_push_flag"
    | "git_force_push_refspec"
    | "git_force_with_lease"
    | "git_hard_reset_protected_branch"
    | "git_hard_reset_unknown_branch"
  >;
  mode: Exclude<GuardRuleMode, "off">;
}

export type BranchResolver = (
  cwd: string,
  signal?: AbortSignal,
) => Promise<string | null>;

export const defaultGitBranchResolver: BranchResolver = async (cwd, signal) => {
  try {
    const res = await execCommand(
      "git",
      ["symbolic-ref", "--quiet", "--short", "HEAD"],
      {
        cwd,
        shell: false,
        timeout: 1500,
        maxBuffer: 4096,
        signal,
      },
    );
    const branch = res.stdout.trim();
    return branch.length > 0 ? branch : null;
  } catch {
    return null;
  }
};

function extractGitSubcommand(tokens: readonly string[]): {
  subcommand: string | null;
  args: string[];
  overrideCwd: string | null;
} {
  // Skip `git` and any global flags before subcommand (e.g. -C <dir>, -c k=v, --git-dir=...)
  let idx = 1;
  let overrideCwd: string | null = null;
  while (idx < tokens.length) {
    const tok = tokens[idx];
    if (tok === "-C" && idx + 1 < tokens.length) {
      overrideCwd = tokens[idx + 1];
      idx += 2;
      continue;
    }
    if ((tok === "-c" || tok === "--git-dir" || tok === "--work-tree") && idx + 1 < tokens.length) {
      idx += 2;
      continue;
    }
    if (tok.startsWith("-")) {
      idx += 1;
      continue;
    }
    return {
      subcommand: tok.toLowerCase(),
      args: tokens.slice(idx + 1),
      overrideCwd,
    };
  }
  return { subcommand: null, args: [], overrideCwd };
}

function isProtectedBranch(
  branch: string,
  protectedBranches: readonly string[],
): boolean {
  const normalized = branch.replace(/^refs\/heads\//, "").trim();
  return protectedBranches.some((pattern) => {
    const clean = pattern.trim();
    if (!clean) return false;
    if (clean.endsWith("/*")) {
      const prefix = clean.slice(0, -1);
      return normalized.startsWith(prefix);
    }
    return normalized === clean;
  });
}

export async function evaluateGitSegments(
  segments: readonly ParsedCommandSegment[],
  settings: OrchestratorSettings,
  context: {
    cwd?: string;
    branchHint?: string | null;
    signal?: AbortSignal;
    resolveBranch?: BranchResolver;
  },
): Promise<GitGuardMatch | null> {
  const guards = settings.guards;
  const resolveBranch = context.resolveBranch ?? defaultGitBranchResolver;

  for (const seg of segments) {
    if (seg.executable !== "git") continue;
    const { subcommand, args, overrideCwd } = extractGitSubcommand(seg.tokens);
    if (!subcommand) continue;

    if (subcommand === "push") {
      let hasForceFlag = false;
      let hasLeaseFlag = false;
      let hasForcedRefspec = false;

      for (const arg of args) {
        if (arg === "--force-with-lease" || arg.startsWith("--force-with-lease=")) {
          hasLeaseFlag = true;
          continue;
        }
        if (
          arg === "-f" ||
          arg === "--force" ||
          arg === "--force-if-includes" ||
          /^-[a-zA-Z]*f[a-zA-Z]*$/.test(arg)
        ) {
          hasForceFlag = true;
          continue;
        }
        if (!arg.startsWith("-") && arg.startsWith("+") && arg.length > 1) {
          hasForcedRefspec = true;
        }
      }

      if (hasForceFlag || hasForcedRefspec) {
        if (guards.forcePush !== "off") {
          return {
            rule: "force-push",
            reasonCode: hasForceFlag
              ? "git_force_push_flag"
              : "git_force_push_refspec",
            mode: guards.forcePush,
          };
        }
      }

      if (hasLeaseFlag) {
        if (guards.forceWithLease !== "off") {
          return {
            rule: "force-with-lease",
            reasonCode: "git_force_with_lease",
            mode: guards.forceWithLease,
          };
        }
      }
    }

    if (subcommand === "reset") {
      const hasHard = args.some((a) => a === "--hard");
      if (!hasHard || guards.hardReset === "off") continue;

      let branch: string | null = context.branchHint ?? null;
      const effectiveCwd = overrideCwd ?? context.cwd;
      if (!branch && effectiveCwd) {
        branch = await resolveBranch(effectiveCwd, context.signal);
      }

      if (branch) {
        if (isProtectedBranch(branch, guards.protectedBranches)) {
          return {
            rule: "hard-reset",
            reasonCode: "git_hard_reset_protected_branch",
            mode: guards.hardReset,
          };
        }
      } else {
        // Branch cannot be verified: follow configured unknownBranch policy
        if (guards.unknownBranch === "protect") {
          return {
            rule: "hard-reset",
            reasonCode: "git_hard_reset_unknown_branch",
            mode: guards.hardReset,
          };
        }
        return {
          rule: "hard-reset",
          reasonCode: "git_hard_reset_unknown_branch",
          mode: "audit-only",
        };
      }
    }
  }

  return null;
}
