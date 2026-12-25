# Paseo Capsule Sync

Encrypted, serverless cross-machine handoff for Paseo conversations and Git working state between macOS (`mac`) and Windows 11 (`rog`).

## What it does

- **Zero-touch capture**: Observes Paseo turns (`agent.turn.before`, periodic 15s active checkpoints, `agent.turn.after`, `agent.close.after`) and debounced worktree changes without calling any LLM.
- **3-layer Git fidelity**: Uses an isolated temporary `GIT_INDEX_FILE` and bare shadow object store to capture (1) unpushed commits, (2) staged index changes, and (3) unstaged changes plus permitted untracked files without modifying the source `.git/index`, `HEAD`, branches, or working tree.
- **Security-first pipeline**: Enforces path denylists (`.env*`, `*.pem`, `*.key`, `id_*`, `*.p12`, `*secret*`, `*token*`, `*credential*`, `.git/`, `node_modules/`), deterministic regex + Shannon-entropy redaction, outgoing commit history inspection, client-side `age` encryption, and Ed25519 manifest signing.
- **Serverless object storage**: Publishes immutable encrypted blobs, signed revision records, and conditional (`If-Match` / `If-None-Match`) host manifests to Cloudflare R2 (zero-dependency AWS SigV4) or a local directory, backed by a persistent offline retry queue and daily PUT circuit breaker.
- **Safe fresh-worktree resume**: Verifies signatures and ancestry, detects forks (`Synced`, `Pending`, `Filtered`, `Blocked`, `Diverged`), restores code into a brand-new isolated Git worktree with zero synthetic commits in `git log`, and launches a local agent with bounded OS-aware context (`macOS zsh <-> Windows PowerShell`) without replaying interrupted turns.

## Local credential setup

Secrets are never stored in Paseo host settings or Git. Provision R2 credentials, your `age` identity, and your host Ed25519 signing key directly into Windows DPAPI or macOS Keychain:

```bash
npm run setup
npm run setup -- --status
```
