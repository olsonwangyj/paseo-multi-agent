# Claude Code Instructions

Follow all shared guidelines in `AGENTS.md` at the repository root.

## Worker Checklist
- All filenames, docs, code comments, and commit messages must be in **English**.
- Work only inside your assigned Git Worktree and authorized file scope.
- Make **frequent atomic English commits** after each small verified step.
- Never run `git push --force`, never store credentials, and never spawn nested subagents.
- Report back concisely: modified/created files, branch and base commit SHA, verification commands and actual results, and any unresolved items.
- Use subscription login only; verify `ANTHROPIC_API_KEY` is unset so no pay-as-you-go API charges occur.
