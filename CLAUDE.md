# Claude Code Instructions

Read and follow all shared engineering and collaboration rules in `AGENTS.md` at the repository root.

## Claude Code Specific Notes
- Make changes only inside your assigned Git Worktree and within the authorized file scope.
- Report back with: modified and newly created files, branch name and base commit SHA, verification/test commands run with actual outputs, and any unresolved items.
- When running as a delegated worker subagent, do not spawn additional subagents.
- Verify that local subscription sign-in is used and that `ANTHROPIC_API_KEY` is not unintentionally set in the shell environment.
