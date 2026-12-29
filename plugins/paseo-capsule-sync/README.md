# Paseo Capsule Sync

Encrypted, serverless multi-machine handoff for [Paseo](https://paseo.sh) conversations and Git worktrees across any number of computers (macOS, Windows, and Linux), with zero always-on server required.

## Features

- **Automatic capture**: Checkpoints conversations and code at the start and end of each turn, periodically during long turns, and when an agent closes. No LLM calls.
- **Continues when a machine goes away**: When a peer goes offline for 60 seconds, its latest session is restored here into a fresh worktree with an idle agent that already has the context. Nothing runs until you send a message, and nothing is taken over while the peer is online, connecting, or unreachable for another reason. Peers your local Paseo daemon does not know count as gone once their capsule is closed or 10 minutes old.
- **One session, many hops**: `A -> B -> A` and `A -> B -> C` handoffs stay one session with its earlier context. Sessions continued separately on two machines are shown as `Diverged` and never merged silently.
- **Exact Git state**: Restores unpushed commits, staged, unstaged, and permitted untracked changes without touching the source index, `HEAD`, or branches. A missing base commit is fetched on resume, without hooks, tags, or ref updates.
- **Encrypted and signed**: Secret files are excluded, text is redacted, payloads are encrypted with `age`, and manifests are signed with Ed25519. Secrets stay in Windows DPAPI or macOS Keychain.
- **No server**: Uses your own Cloudflare R2 (S3) bucket or a shared local directory, with a persistent offline queue and a daily upload budget.

## Prerequisites

- **Paseo**: `>=0.22.4` on macOS, Windows, or Linux with plugins enabled (`paseo daemon config set pluginsEnabled true`)
- **Git**: Installed and available on `PATH`
- **`age` CLI**:
  - macOS: `brew install age`
  - Windows: `winget install FiloSottile.age` (or `scoop install age`)
  - Linux: `apt install age` / `pacman -S age` (or your distro package manager)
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

### 2. Provision local secrets (per computer)

Generate one shared `age` keypair once and store the private identity (`AGE-SECRET-KEY-...`) safely in your password manager so every computer can import the same private key:

```bash
age-keygen
```

Then run the local interactive credential setup script on each computer (writes directly to Windows DPAPI or macOS Keychain; never writes secrets to Git or Paseo host settings). By default, the host ID is derived from your machine hostname, or you can pass `--host <host-id>`:

```bash
node scripts/setup-secrets.mjs --host work-laptop
# Check stored secret readiness without printing values:
node scripts/setup-secrets.mjs --host work-laptop --status
```

### 3. Configure non-secret host settings in Paseo

Open **Settings -> Plugins -> Capsule Sync** on each host:

| Setting | Example | Notes |
| :--- | :--- | :--- |
| Enable Capsule Sync | `On` | Starts capture and peer polling |
| Host ID | `work-laptop` | Unique lowercase ID (`a-z`, `0-9`, `.`, `_`, `-`) per computer |
| Storage | `Cloudflare R2` | Or `Local directory` with a **Local path** |
| Endpoint | `https://<account-id>.r2.cloudflarestorage.com` | Root S3 endpoint (no bucket suffix) |
| Bucket | `paseo-capsules` | Private bucket name |
| age public key | `age1...` or `age1pq1...` | Shared by all computers |
| Trusted signing keys (JSON) | `{ "work-laptop": "...", "home-desktop": "..." }` | One key per host, from **Copy public key** or `setup-secrets.mjs` |

Click **Save**, then **Validate**. It checks Git, `age`, secrets, settings, and storage, and lists only what failed.

**Advanced** holds the optional settings: R2 region and object prefix (the prefix must match your lifecycle rule), code and untracked file capture, automatic continuation, notifications, the worktree folder, a repository map for clones that are not found automatically, and the provider for resumed agents.

### Upgrading

Update the plugin on all computers together. Older versions reject capsules that carry the new `sourceServerId` field.

## Usage

- **Resume**: Run **Open Capsule Sync** from the Command Center, type `/resume` or `/resume <host-id>`, or click a notification. Select a capsule and press **Resume**. Extra choices appear only when they matter: several matching repositories, a missing base commit, or a diverged session.
- **Capture now**: Type `/capture` in an agent composer. This is only needed when file changes are not detected, for example on some network drives.

### When an old agent is archived

After a session comes back to a computer that still has its older agent, that agent is archived only if everything in it is already contained in the new one: it is idle and quiet for 30 seconds, has no pending work or unarchived child agents, every checkpoint is uploaded, and its working tree matches the last upload. Otherwise it stays, and you are notified if its code has unsynced changes. Sending a message to an older agent starts a separate session. A peer being ahead never archives anything.

## Development & Verification

```bash
cd plugins/paseo-capsule-sync
npm install
npm run typecheck
npm test
```

## License

[MIT](../../LICENSE)
