#!/usr/bin/env node
/**
 * Local credential provisioning CLI for paseo-capsule-sync (`npm run setup`).
 *
 * Uses Node.js built-ins only. Writes secrets exclusively to Windows DPAPI
 * (`~/.paseo/paseo-capsule-sync.secrets.dpapi`) or macOS Keychain (`/usr/bin/security`).
 * Never prints secret values, never writes secrets into Git or Paseo host JSON settings.
 */
import { spawn } from "node:child_process";
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir, hostname } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";

const SECRET_NAMES = ["ageIdentity", "accessKeyId", "secretAccessKey", "manifestSigningKey"];
const HOST_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const AGE_PRIVATE_KEY_RE = /AGE-SECRET-KEY-(?:PQ-)?1[0-9A-Z]{58}/;
const AGE_PRIVATE_KEY_EXACT_RE = /^AGE-SECRET-KEY-(?:PQ-)?1[0-9A-Z]{58}$/;
const AGE_PUBLIC_KEY_RE = /age1(?:pq1[02-9ac-hj-np-z]{1900,2100}|[02-9ac-hj-np-z]{58})/;
const AGE_PUBLIC_KEY_EXACT_RE = /^(?:age1[02-9ac-hj-np-z]{58}|age1pq1[02-9ac-hj-np-z]{1900,2100})$/;
const KEYCHAIN_SERVICE = "paseo-capsule-sync";
const DPAPI_FILE = join(homedir(), ".paseo", "paseo-capsule-sync.secrets.dpapi");

function sanitizeHostId(raw) {
  const cleaned = String(raw ?? "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/-{2,}/g, "-")
    .replace(/^[^a-z0-9]+/, "")
    .replace(/[-._]+$/, "")
    .slice(0, 64)
    .replace(/[-._]+$/, "");
  return cleaned && HOST_ID_PATTERN.test(cleaned) ? cleaned : "my-device";
}

const PROTECT_SCRIPT = [
  "Add-Type -AssemblyName System.Security;",
  "$in = [Console]::In.ReadToEnd().Trim();",
  "$bytes = [Convert]::FromBase64String($in);",
  "$protected = [System.Security.Cryptography.ProtectedData]::Protect($bytes, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser);",
  "[Console]::Out.Write([Convert]::ToBase64String($protected))",
].join(" ");

const UNPROTECT_SCRIPT = [
  "Add-Type -AssemblyName System.Security;",
  "$in = [Console]::In.ReadToEnd().Trim();",
  "$protected = [Convert]::FromBase64String($in);",
  "$bytes = [System.Security.Cryptography.ProtectedData]::Unprotect($protected, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser);",
  "[Console]::Out.Write([Convert]::ToBase64String($bytes))",
].join(" ");

function run(command, args, stdin) {
  return new Promise((resolve) => {
    const child = spawn(command, args, {
      shell: false,
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const out = [];
    const err = [];
    child.stdout.on("data", (d) => out.push(d));
    child.stderr.on("data", (d) => err.push(d));
    child.on("error", (e) =>
      resolve({ code: null, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), errCode: e.code }),
    );
    child.on("close", (code) =>
      resolve({ code, stdout: Buffer.concat(out), stderr: Buffer.concat(err), errCode: null }),
    );
    child.stdin.on("error", () => {});
    if (stdin !== undefined) child.stdin.end(stdin);
    else child.stdin.end();
  });
}

async function dpapiLoad() {
  try {
    const raw = await readFile(DPAPI_FILE, "utf8");
    const parsed = JSON.parse(raw);
    if (parsed && parsed.version === 1 && parsed.records) return parsed;
  } catch (err) {
    if (err && err.code === "ENOENT") return { version: 1, records: {} };
    throw err;
  }
  return { version: 1, records: {} };
}

async function dpapiSave(data) {
  await mkdir(dirname(DPAPI_FILE), { recursive: true });
  const tmp = `${DPAPI_FILE}.${randomUUID()}.tmp`;
  await writeFile(tmp, JSON.stringify(data, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
  try {
    await rename(tmp, DPAPI_FILE);
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => {});
    throw err;
  }
}

function createStore(hostId) {
  if (process.platform === "win32") {
    return {
      kind: "windows-dpapi",
      async has(name) {
        const data = await dpapiLoad();
        return typeof data.records[name] === "string" && data.records[name].length > 0;
      },
      async read(name) {
        const data = await dpapiLoad();
        const b64 = data.records[name];
        if (!b64) return null;
        const res = await run(
          "powershell.exe",
          ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", UNPROTECT_SCRIPT],
          b64,
        );
        if (res.code !== 0) throw new Error(`DPAPI unprotect failed for ${name}`);
        return Buffer.from(res.stdout.toString("utf8").trim(), "base64");
      },
      async write(name, buf) {
        const res = await run(
          "powershell.exe",
          ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", PROTECT_SCRIPT],
          buf.toString("base64"),
        );
        if (res.code !== 0) throw new Error(`DPAPI protect failed for ${name}`);
        const data = await dpapiLoad();
        data.records[name] = res.stdout.toString("utf8").trim();
        await dpapiSave(data);
      },
    };
  }

  if (process.platform === "darwin") {
    const acct = (name) => `${hostId}/${name}`;
    return {
      kind: "macos-keychain",
      async has(name) {
        const res = await run("/usr/bin/security", [
          "find-generic-password",
          "-s",
          KEYCHAIN_SERVICE,
          "-a",
          acct(name),
        ]);
        return res.code === 0;
      },
      async read(name) {
        const res = await run("/usr/bin/security", [
          "find-generic-password",
          "-s",
          KEYCHAIN_SERVICE,
          "-a",
          acct(name),
          "-w",
        ]);
        if (res.code !== 0) return null;
        const raw = res.stdout.toString("utf8").trim();
        return raw.startsWith("b64:")
          ? Buffer.from(raw.slice(4), "base64")
          : Buffer.from(raw, "utf8");
      },
      async write(name, buf) {
        const cmd = `add-generic-password -U -s ${KEYCHAIN_SERVICE} -a ${acct(name)} -w b64:${buf.toString("base64")}\n`;
        const res = await run("/usr/bin/security", ["-i"], cmd);
        if (res.code !== 0) throw new Error(`Keychain write failed for ${name}`);
      },
    };
  }

  throw new Error(`Unsupported platform "${process.platform}" for native secret storage.`);
}

function deriveSigningPublicInfo(pem) {
  const priv = createPrivateKey(pem);
  const pub = createPublicKey(priv);
  const spki = pub.export({ type: "spki", format: "der" });
  const pubB64Url = Buffer.from(spki).toString("base64url");
  const fp = createHash("sha256").update(pubB64Url).digest("hex").slice(0, 16);
  return { pubB64Url, fp };
}

function promptQuestion(rl, question) {
  return new Promise((resolve) => rl.question(question, (ans) => resolve(ans.trim())));
}

/** Strip terminal ANSI CSI / bracketed-paste escape sequences (e.g. `\x1b[200~`...`\x1b[201~`). */
function stripTerminalEscapes(text) {
  return text.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "").replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "");
}

function sanitizeSecretInput(raw) {
  return stripTerminalEscapes(raw).trim().replace(/^["'](.*)["']$/, "$1").trim();
}

function promptHidden(question) {
  return new Promise((resolve) => {
    if (!process.stdin.isTTY) {
      const rl = createInterface({ input: process.stdin, output: process.stdout });
      rl.question(question, (ans) => {
        rl.close();
        resolve(sanitizeSecretInput(ans));
      });
      return;
    }
    process.stdout.write(question);
    const stdin = process.stdin;
    const prevRaw = stdin.isRaw;
    stdin.setRawMode(true);
    stdin.resume();
    let value = "";
    let escBuffer = "";
    let inEscape = false;
    const onData = (chunk) => {
      const str = chunk.toString("utf8");
      for (const ch of str) {
        if (inEscape) {
          escBuffer += ch;
          if ((ch >= "@" && ch <= "~") || escBuffer.length > 32) {
            inEscape = false;
            escBuffer = "";
          }
          continue;
        }
        if (ch === "\x1b") {
          inEscape = true;
          escBuffer = "\x1b";
          continue;
        }
        if (ch === "\r" || ch === "\n") {
          stdin.setRawMode(Boolean(prevRaw));
          stdin.pause();
          stdin.removeListener("data", onData);
          process.stdout.write("\n");
          resolve(sanitizeSecretInput(value));
          return;
        }
        if (ch === "\u0003") {
          stdin.setRawMode(Boolean(prevRaw));
          process.stdout.write("\nAborted.\n");
          process.exit(1);
        }
        if (ch === "\u007f" || ch === "\b") {
          if (value.length > 0) value = value.slice(0, -1);
        } else if (ch >= " ") {
          value += ch;
        }
      }
    };
    stdin.on("data", onData);
  });
}

function hasControlOrEscapeChars(text) {
  return /\x1b|[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(text);
}

async function printStatus(store, hostId) {
  const status = {};
  const formatValid = {};
  for (const name of SECRET_NAMES) {
    status[name] = await store.has(name);
    if (status[name]) {
      const buf = await store.read(name);
      if (buf) {
        try {
          const text = buf.toString("utf8");
          if (name === "ageIdentity") {
            formatValid[name] = AGE_PRIVATE_KEY_EXACT_RE.test(text.trim());
          } else if (name === "manifestSigningKey") {
            formatValid[name] = text.includes("BEGIN PRIVATE KEY");
          } else {
            formatValid[name] = text.length > 0 && !hasControlOrEscapeChars(text) && !/\s/.test(text);
          }
        } finally {
          buf.fill(0);
        }
      }
    }
  }
  let signingPublicKey = null;
  let signingKeyFingerprint = null;
  if (status.manifestSigningKey) {
    const buf = await store.read("manifestSigningKey");
    if (buf) {
      try {
        const info = deriveSigningPublicInfo(buf.toString("utf8"));
        signingPublicKey = info.pubB64Url;
        signingKeyFingerprint = info.fp;
      } finally {
        buf.fill(0);
      }
    }
  }
  console.log(
    JSON.stringify(
      {
        hostId,
        storeKind: store.kind,
        secretsPresent: status,
        secretsFormatValid: formatValid,
        signingPublicKey,
        signingKeyFingerprint,
      },
      null,
      2,
    ),
  );
}

async function writeAndVerify(store, name, buf) {
  await store.write(name, buf);
  const readBack = await store.read(name);
  if (!readBack || !Buffer.isBuffer(readBack) || !readBack.equals(buf)) {
    if (readBack && Buffer.isBuffer(readBack)) readBack.fill(0);
    throw new Error(`Round-trip secret store verification failed for "${name}".`);
  }
  readBack.fill(0);
}

async function main() {
  const args = process.argv.slice(2);
  const statusOnly = args.includes("--status");
  const hostIdx = args.indexOf("--host");
  let hostId;
  if (hostIdx !== -1) {
    const rawArg = args[hostIdx + 1];
    const normalized = typeof rawArg === "string" ? rawArg.trim().toLowerCase() : "";
    if (!normalized || !HOST_ID_PATTERN.test(normalized)) {
      console.error(
        `Invalid --host value "${rawArg ?? ""}". Host ID must be 1-64 lowercase letters, digits, '.', '_', or '-'.`,
      );
      process.exit(1);
    }
    hostId = normalized;
  } else {
    hostId = sanitizeHostId(hostname());
  }

  const store = createStore(hostId);

  if (statusOnly) {
    await printStatus(store, hostId);
    return;
  }

  console.log(`Paseo Capsule Sync - Local Credential Setup (host: ${hostId}, store: ${store.kind})`);
  console.log("Secrets are stored ONLY in your OS native secret store and are never printed.\n");

  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    // 1. R2 Access Key ID
    const setR2 = await promptQuestion(rl, "Configure Cloudflare R2 credentials now? [y/N]: ");
    if (setR2.toLowerCase() === "y") {
      rl.pause();
      const accessKeyId = await promptHidden("R2 Access Key ID (hidden): ");
      const secretAccessKey = await promptHidden("R2 Secret Access Key (hidden): ");
      rl.resume();
      if (accessKeyId) {
        const buf = Buffer.from(accessKeyId, "utf8");
        try {
          await writeAndVerify(store, "accessKeyId", buf);
        } finally {
          buf.fill(0);
        }
        console.log("Saved and verified R2 Access Key ID.");
      }
      if (secretAccessKey) {
        const buf = Buffer.from(secretAccessKey, "utf8");
        try {
          await writeAndVerify(store, "secretAccessKey", buf);
        } finally {
          buf.fill(0);
        }
        console.log("Saved and verified R2 Secret Access Key.");
      }
    }

    // 2. age identity (generate via age-keygen or import existing)
    const ageChoice = await promptQuestion(
      rl,
      "age encryption key: [g]enerate new via age-keygen, [i]mport existing private key, or [s]kip? [s]: ",
    );
    if (ageChoice.toLowerCase() === "g") {
      const gen = await run("age-keygen", []);
      try {
        if (gen.errCode === "ENOENT" || gen.code !== 0) {
          console.error(
            "age-keygen was not found on PATH. Install age first (brew install age / scoop install age).",
          );
        } else {
          const text = gen.stdout.toString("utf8");
          const pubMatch = new RegExp(`public key:\\s*(${AGE_PUBLIC_KEY_RE.source})`).exec(text);
          const privMatch = AGE_PRIVATE_KEY_RE.exec(text);
          if (privMatch) {
            const buf = Buffer.from(privMatch[0], "utf8");
            try {
              await writeAndVerify(store, "ageIdentity", buf);
            } finally {
              buf.fill(0);
            }
            console.log("Saved and verified newly generated age private identity in OS secret store.");
            if (pubMatch) {
              console.log(`Public age recipient (paste into Paseo Settings on all hosts):\n  ${pubMatch[1]}`);
            }
          }
        }
      } finally {
        gen.stdout.fill(0);
        gen.stderr.fill(0);
      }
    } else if (ageChoice.toLowerCase() === "i") {
      rl.pause();
      const rawIdentity = await promptHidden("Paste AGE-SECRET-KEY-... identity (hidden): ");
      rl.resume();
      const extracted = AGE_PRIVATE_KEY_RE.exec(rawIdentity);
      if (!extracted) {
        if (AGE_PUBLIC_KEY_EXACT_RE.test(rawIdentity)) {
          console.error(
            "You pasted the PUBLIC key (age1...). Please paste the PRIVATE key starting with AGE-SECRET-KEY-1... or AGE-SECRET-KEY-PQ-1...",
          );
        } else {
          console.error(
            `Invalid age private identity format (expected AGE-SECRET-KEY-1... or AGE-SECRET-KEY-PQ-1..., received length ${rawIdentity.length}).`,
          );
        }
      } else {
        const identity = extracted[0];
        const buf = Buffer.from(identity, "utf8");
        try {
          await writeAndVerify(store, "ageIdentity", buf);
        } finally {
          buf.fill(0);
        }
        console.log("Saved and verified imported age private identity in OS secret store.");
      }
    }

    // 3. Host Ed25519 manifest signing key
    const hasSigning = await store.has("manifestSigningKey");
    if (!hasSigning) {
      const genSign = await promptQuestion(
        rl,
        "Generate a new Ed25519 manifest signing key for this host? [Y/n]: ",
      );
      if (genSign.toLowerCase() !== "n") {
        const { privateKey } = generateKeyPairSync("ed25519");
        const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
        const buf = Buffer.from(pem, "utf8");
        try {
          await writeAndVerify(store, "manifestSigningKey", buf);
        } finally {
          buf.fill(0);
        }
        const info = deriveSigningPublicInfo(pem);
        console.log(
          `Generated and verified host signing key (fingerprint ${info.fp}).\nPaste this public signing key into trustedSigningKeys ("${hostId}") on your other hosts:\n  ${info.pubB64Url}`,
        );
      }
    } else {
      console.log("Host Ed25519 manifest signing key is already configured.");
    }

    console.log("\nCurrent secret store status:");
    await printStatus(store, hostId);
  } finally {
    rl.close();
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
