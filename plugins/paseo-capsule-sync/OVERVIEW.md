Capsule Sync captures encrypted snapshots of Paseo conversations and Git working state so you can close one computer and continue the same work on any other machine without keeping either computer online.

## How it works

During active sessions, the plugin observes Paseo lifecycle hooks (`agent.turn.before`, periodic checkpoints during long turns, `agent.turn.after`, and `agent.close.after`) and debounced file changes in the workspace. Capture runs deterministically without making LLM calls.

For Git repositories, the plugin uses an isolated temporary `GIT_INDEX_FILE` and a shadow bare object store to package unpushed commits, staged index changes, unstaged changes, and permitted untracked files into a thin Git bundle. It never modifies the source repository index, `HEAD`, branches, or working files, and never pushes WIP state to the project remote.

Before upload, files matching the path denylist (`.env*`, `*.pem`, `*.key`, `id_*`, `*.p12`, `*secret*`, `*token*`, `*credential*`, `.git/`, `node_modules/`, and files over the size cap) are excluded, and conversation text and diffs pass through regex and Shannon-entropy redaction. Payloads are encrypted locally with the `age` public key and uploaded as immutable objects to Cloudflare R2 (or a configured local directory), followed by an Ed25519-signed revision record and a conditional host manifest (`If-Match` / `If-None-Match`).

On peer machines, Capsule Sync verifies signatures and revision ancestry, then restores a session into a fresh isolated Git worktree with an idle agent once its source computer has been offline for 60 seconds. Computers that the local Paseo daemon does not know are judged by the capsule instead: it must be closed or at least 10 minutes old. Sessions that were continued on several computers are marked as diverged and wait for your decision. Auto-restore never starts an LLM turn and never replays interrupted commands.

When a session returns to a computer that still has its older agent, that agent is archived only if all of its messages and code are already contained in the restored session. Anything unsynced or uncertain keeps it in place.

Open the Capsule Sync screen from the Command Center (**Open Capsule Sync**), with the `/resume [host-id]` slash command, or from a notification. `/capture` checkpoints the current conversation immediately.

## Setup

Requires Paseo `>=0.22.4` on macOS, Windows, or Linux (native secret storage supports macOS Keychain and Windows DPAPI), Git, and the `age` CLI (`age` and `age-keygen`, supporting both classic X25519 and `age` v1.3+ hybrid post-quantum keys).

1. Create a private Cloudflare R2 bucket (or select a local directory backend) and configure a lifecycle expiration rule for old encrypted blobs under `<prefix>/blobs/`.
2. Provision secrets locally on each host using the bundled setup script (`node scripts/setup-secrets.mjs --host <host-id>`). Secrets are stored exclusively in Windows DPAPI (`~/.paseo/paseo-capsule-sync.secrets.dpapi`) or macOS Keychain and are never stored in Paseo host settings JSON or sent over plugin RPCs. See [README.md](https://github.com/olsonwangyj/paseo-multi-agent/blob/main/plugins/paseo-capsule-sync/README.md) for full setup instructions.
3. Open **Settings -> Plugins -> Capsule Sync** on each computer to enter the non-secret configuration: a unique lowercase host ID (for example, `laptop` or `desktop`), storage, R2 endpoint and bucket, shared `age` public key, and the JSON map of trusted host Ed25519 signing public keys.
4. Press **Validate** to check Git, `age`, secrets, settings, and storage. Only failed checks are listed.

## Data access, settings, and limits

- **Where data goes**: Encrypted conversation capsules and encrypted Git bundles are uploaded to your configured Cloudflare R2 bucket (via direct HTTPS with AWS SigV4) or written to your configured local directory. When you resume a session and send your next message, bounded continuation context is delivered to the local agent provider you select.
- **Local files and permissions**: The server plugin runs with daemon user permissions to read Paseo agent timelines, run read-only Git inspection commands, create new Git worktrees on resume, fetch a missing base commit from the configured Git remote on resume, archive replaced agents, call the local `age` CLI, read credentials from Windows DPAPI or macOS Keychain, and persist an offline retry queue (`~/.paseo/capsule-sync-queue.json`) and processed-revision state (`~/.paseo/capsule-sync-auto-resume-<host>.json`). It does not download or install external software.
- **Key settings**: Host ID, storage, `age` public key, and trusted signing keys. Advanced settings cover code and untracked file capture, automatic continuation, notifications, the worktree folder, a repository map, and the provider for resumed agents.
- **Known limits**: Update the plugin on all computers together, because older versions reject capsules from newer ones. Live provider processes, running terminals, and pending permission prompts are not migrated across machines. Abrupt sleep or offline loss can leave the final few seconds before the last completed upload only on the source computer. Local `.env` files, ignored secrets, and host-specific build artifacts remain local to each machine.
