# Agent Guidelines

## Verification
- `python scripts/repo_lint.py`
- `python -m unittest discover -s tests -v`
- In each modified `plugins/<name>/`: `npm run typecheck && npm test`

## Safety Rules
- Keep committed filenames, code, comments, docs, and commits in English.
- Never run `git push --force` or rewrite shared Git history.
- Never commit secrets or silently fall back to pay-as-you-go API billing.
