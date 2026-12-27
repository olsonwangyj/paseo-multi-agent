Capsule Sync captures encrypted snapshots of Paseo conversations and Git working state so you can close one computer and continue the same work on any other machine without keeping either computer online.

## How it works

During active sessions, the plugin observes Paseo lifecycle hooks (`agent.turn.before`, periodic checkpoints during long turns, `agent.turn.after`, and `agent.close.after`) and debounced file changes in the workspace. Capture runs deterministically without making LLM calls.

For Git repositories, the plugin uses an isolated temporary `GIT_INDEX_FILE` and a shadow bare object store to package unpushed commits, staged index changes, unstaged changes, and permitted untracked files into a thin Git bundle. It never modifies the source repository index, `HEAD`, branches, or working files, and never pushes WIP state to the project remote.

Before upload, files matching the path denylist (`.env*`, `*.pem`, `*.key`, `id_*`, `*.p12`, `*secret*`, `*token*`, `*credential*`, `.git/`, `node_modules/`, and files over the size cap) are excluded, and conversation text and diffs pass through regex and Shannon-entropy redaction. Payloads are encrypted locally with the `age` public key and uploaded as immutable objects to Cloudflare R2 (or a configured local directory), followed by an Ed25519-signed revision record and a conditional host manifest (`If-Match` / `If-None-Match`).

On peer machines, Capsule Sync polls remote host manifests in the background, verifies signatures and revision ancestry across all participating hosts, detects divergence, and either pre-restores clean peer sessions into a fresh isolated Git worktree with a standby idle agent or notifies you to inspect them in the Capsule Sync screen. Open the Capsule Sync screen anytime via Command Center (**Open Capsule Sync**), the `/resume [host-id]` slash command, or by tapping a peer capsule notification. Auto-restore never triggers an automatic LLM turn and never replays interrupted commands.

## Setup

Requires Paseo `>=0.22.4` on macOS, Windows, or Linux (native secret storage supports macOS Keychain and Windows DPAPI), Git, and the `age` CLI (`age` and `age-keygen`, supporting both classic X25519 and `age` v1.3+ hybrid post-quantum keys).

1. Create a private Cloudflare R2 bucket (or select a local directory backend) and configure a lifecycle expiration rule for old encrypted blobs under `<prefix>/blobs/`.
2. Provision secrets locally on each host using the bundled setup script (`node scripts/setup-secrets.mjs --host <host-id>`). Secrets are stored exclusively in Windows DPAPI (`~/.paseo/paseo-capsule-sync.secrets.dpapi`) or macOS Keychain and are never stored in Paseo host settings JSON or sent over plugin RPCs. See [README.md](https://github.com/olsonwangyj/paseo-multi-agent/blob/main/plugins/paseo-capsule-sync/README.md) for full setup instructions.
3. Open **Settings -> Plugins -> Capsule Sync** on each computer to enter the non-secret configuration: a unique lowercase host identity (for example, `laptop` or `desktop`), storage backend, R2 endpoint and bucket, shared `age` public key, and the JSON map of trusted host Ed25519 signing public keys.
4. Run **Diagnostics -> Run checks** to verify Git, `age`, native secret storage, settings, and storage connectivity.

## Data access, settings, and limits

- **Where data goes**: Encrypted conversation capsules and encrypted Git bundles are uploaded to your configured Cloudflare R2 bucket (via direct HTTPS with AWS SigV4) or written to your configured local directory. When you resume a session and send your next message, bounded continuation context is delivered to the local agent provider you select.
- **Local files and permissions**: The server plugin runs with daemon user permissions to read Paseo agent timelines, run read-only Git inspection commands, create new Git worktrees on resume, call the local `age` CLI, read credentials from Windows DPAPI or macOS Keychain, and persist an offline retry queue (`~/.paseo/capsule-sync-queue.json`) and processed-revision state (`~/.paseo/capsule-sync-auto-resume-<host>.json`). It does not download or install external software.
- **Key settings**: Configure host identity, trusted host signing keys, automatic capture, code snapshots, permitted untracked files, wake auto-restore, peer notifications, active capture interval, peer poll interval, daily PUT budget, and maximum encrypted blob size.
- **Known limits**: Live provider processes, running terminals, and pending permission prompts are not migrated across machines. Abrupt sleep or offline loss can leave the final few seconds before the last completed upload only on the source computer. Local `.env` files, ignored secrets, and host-specific build artifacts remain local to each machine.
