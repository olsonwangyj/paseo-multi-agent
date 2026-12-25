import { resolve } from "node:path";
import type { PaseoApi } from "@getpaseo/client";
import type { RepoCandidate } from "../shared/rpc";
import type { Digest, GitOid } from "../shared/schemas";
import type { HostSettings } from "../shared/settings";
import { runGit } from "./git/exec";
import { resolveRepoIdentity } from "./git/inspect";
import { sha256Hex } from "./security/signatures";

export interface ResolvedRepoCandidate extends RepoCandidate {
  localPath: string;
}

export class RepositoryResolver {
  private readonly candidatePaths = new Map<string, ResolvedRepoCandidate>();

  getByCandidateId(candidateId: string): ResolvedRepoCandidate | null {
    return this.candidatePaths.get(candidateId) ?? null;
  }

  /**
   * Resolves local destination repositories matching `targetRepoId` strictly by verified
   * repository identity (explicit `repoRootMap`, then Paseo projects and workspaces).
   * Never guesses based on folder name alone.
   */
  async findMatchingRepos(
    targetRepoId: Digest,
    baseSha: GitOid | null,
    settings: HostSettings,
    paseo?: PaseoApi,
  ): Promise<ResolvedRepoCandidate[]> {
    const seenTopLevels = new Set<string>();
    const results: ResolvedRepoCandidate[] = [];

    const considerDir = async (dirPath: string, sourceLabel: string, explicitMatch = false) => {
      const normalized = resolve(dirPath);
      const identity = await resolveRepoIdentity(normalized);
      if (!identity) return;
      if (!explicitMatch && identity.repoId !== targetRepoId) return;
      if (seenTopLevels.has(identity.topLevel)) return;
      seenTopLevels.add(identity.topLevel);

      let hasBase = true;
      if (baseSha !== null) {
        const res = await runGit(["-C", identity.topLevel, "cat-file", "-e", `${baseSha}^{commit}`]);
        hasBase = res.exitCode === 0;
      }

      const id = sha256Hex(`${targetRepoId}:${identity.topLevel}`).slice(0, 24);
      const candidate: ResolvedRepoCandidate = {
        id,
        label: sourceLabel,
        repoId: targetRepoId,
        hasBase,
        localPath: identity.topLevel,
      };
      this.candidatePaths.set(id, candidate);
      results.push(candidate);
    };

    // 1. Explicit host settings repoRootMap.
    const mappedPath = settings.repoRootMap[targetRepoId];
    if (mappedPath) {
      await considerDir(mappedPath, `Mapped: ${mappedPath}`, true);
    }

    // 2. Paseo projects and workspaces discovery.
    if (paseo) {
      try {
        const projectsRes = await paseo.projects.list();
        const projects = projectsRes?.projects ?? [];
        for (const project of projects) {
          if (project.projectRootPath) {
            await considerDir(
              project.projectRootPath,
              `Project: ${project.projectDisplayName || project.projectRootPath}`,
            );
          }
        }
      } catch {
        // Ignore discovery failure; explicit map still works.
      }

      try {
        const wsRes = await paseo.workspaces.list();
        const workspaces = wsRes?.entries ?? [];
        for (const ws of workspaces) {
          if (ws.workspaceDirectory) {
            await considerDir(
              ws.workspaceDirectory,
              `Workspace: ${ws.name || ws.workspaceDirectory}`,
            );
          }
        }
      } catch {
        // Ignore discovery failure.
      }
    }

    return results;
  }
}
