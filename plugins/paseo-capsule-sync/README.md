# Paseo Capsule Sync

Encrypted, serverless cross-machine handoff for [Paseo](https://paseo.sh) conversations and Git worktrees between **macOS** and **Windows 11**, with zero always-on server required.

Full architecture specification: [docs/architecture/capsule-sync.md](../../docs/architecture/capsule-sync.md).

## Features

- **Zero-touch background capture**: Captures conversations on `agent.turn.before`, periodic active-turn checkpoints, `agent.turn.after`, and `agent.close.after` with zero LLM calls.
- **3-layer Git fidelity**: Uses an isolated temporary `GIT_INDEX_FILE` and shadow bare object store to bundle unpushed commits, staged index changes, unstaged edits, and permitted untracked files without touching the source `.git/index`, `HEAD`, or branches.
- **Security-first pipeline**: Path denylists (`.env*`, `*.pem`, `*.key`, `id_*`, `*.p12`, `*secret*`, `*token*`, `*credential*`, `.git/`, `node_modules/`), regex + Shannon-entropy redaction, client-side `age` encryption (classic X25519 and `age` v1.3+ post-quantum hybrid keys), Ed25519 manifest signing, and OS native secret storage (Windows DPAPI / macOS Keychain).
- **Zero-dependency Cloudflare R2 / S3 transport**: Built-in AWS SigV4 client using Node.js `node:crypto` and native `fetch()`, atomic manifest publication (`If-Match` / `If-None-Match`), persistent offline retry queue, daily PUT budget circuit breaker, and a `local-dir` backend option.
- **Wake auto-restore & safe fresh-worktree resume**: Polls peer manifests on wake, verifies signatures and revision ancestry, detects forks (`Diverged`), restores code into a fresh isolated Git worktree with zero synthetic commits, injects bounded cross-OS context (`macOS zsh <-> Windows PowerShell`), and never triggers automatic LLM turns or replays interrupted commands.

## Prerequisites

- **Paseo**: `>=0.22.4` on macOS and/or Windows 11 with plugins enabled (`paseo daemon config set pluginsEnabled true`)
- **Git**: Installed and available on `PATH`
- **`age` CLI**:
  - macOS: `brew install age`
  - Windows: `winget install FiloSottile.age` (or `scoop install age`)
- **Storage**: A private **Cloudflare R2** bucket (free tier: 10 GB storage, 1M Class A ops/mo, 10M Class B ops/mo, zero egress fees) or a local directory backend

## Installation

Install directly from GitHub:

```bash
paseo plugin add git:olsonwangyj/paseo-multi-agent:plugins/paseo-capsule-sync
```

Or from a local clone:

```bash
paseo plugin install /absolute/path/to/paseo-multi-agent/plugins/paseo-capsule-sync
```

## Setup

### 1. Create a private Cloudflare R2 bucket

1. In Cloudflare Dashboard -> **R2 Object Storage**, create a private bucket (for example `paseo-capsules`) with Public Access **disabled**.
2. Under bucket **Settings -> Object lifecycle rules**, add an expiration rule for prefix `paseo-capsule-sync/v1/blobs/` (e.g., delete after 14 days).
3. Under **R2 Overview -> Manage R2 API Tokens**, create an API token with **Object Read & Write** scoped strictly to `paseo-capsules`. Save the S3 Endpoint (`https://<account-id>.r2.cloudflarestorage.com`), `Access Key ID`, and `Secret Access Key` in your password manager.

### 2. Provision local secrets (per host)

Generate one shared `age` keypair once and store the private identity (`AGE-SECRET-KEY-...`) safely in your password manager so both laptops can import the same private key:

```bash
age-keygen
```

Then run the local interactive credential setup script on each laptop (writes directly to Windows DPAPI or macOS Keychain; never writes secrets to Git or Paseo host settings):

```bash
node scripts/setup-secrets.mjs
# Check stored secret readiness without printing values:
node scripts/setup-secrets.mjs --status
```

### 3. Configure non-secret host settings in Paseo

Open **Settings -> Plugins -> Capsule Sync** on each host and configure:

| Setting | Example | Notes |
| :--- | :--- | :--- |
| Enable Capsule Sync | `On` | Activates background capture and wake polling |
| Host identity | `mac` or `rog` | Unique per laptop |
| Storage backend | `r2` | Or `local-dir` |
| R2 Endpoint URL | `https://<account-id>.r2.cloudflarestorage.com` | Root S3 endpoint (no bucket suffix) |
| R2 Bucket | `paseo-capsules` | Private bucket name |
| Object Prefix | `paseo-capsule-sync/v1` | Match your R2 lifecycle rule prefix |
| age Public Key | `age1...` or `age1pq1...` | Shared recipient key across both laptops |
| Trusted mac / rog signing public key | Base64URL Ed25519 key | Printed by `setup-secrets.mjs` on each host |
| Auto-restore on wake | `On` | Pre-restores clean `peer_ahead` sessions into standby worktrees (zero LLM burn) |
| Notify on peer capsules | `On` | Native Paseo notifications for restored and diverged sessions |

Click **Save settings**, then run **Diagnostics -> Run checks** to verify Git, `age`, native secret store, settings, and R2 connectivity.

## Development & Verification

```bash
cd plugins/paseo-capsule-sync
npm install
npm run typecheck
npm test
```

## License

[MIT](../../LICENSE)
