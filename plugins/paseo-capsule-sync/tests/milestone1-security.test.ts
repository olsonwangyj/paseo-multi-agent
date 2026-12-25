import assert from "node:assert/strict";
import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { canonicalJson, truncateUtf8, utf8ByteLength } from "../shared/canonical";
import { CapsuleSyncError } from "../shared/errors";
import { isPortablePath, validateRelativePath } from "../shared/paths";
import {
  capsuleManifestSchema,
  codeSnapshotMetaSchema,
  conversationCapsuleSchema,
  MAX_BLOB_BYTES,
  storageKeySchema,
  type UnsignedCapsuleManifest,
} from "../shared/schemas";
import {
  DEFAULT_HOST_SETTINGS,
  hostSettingsSchema,
  isAgePublicKey,
  validateActiveHostSettings,
  validateEndpointUrl,
} from "../shared/settings";
import type { ProcessRunner } from "../server/process";
import { AgeCipher } from "../server/security/age";
import { checkFileEligibility, isDeniedPath } from "../server/security/denylist";
import { WindowsDpapiSecretStore } from "../server/security/dpapi";
import { MacKeychainSecretStore } from "../server/security/keychain";
import {
  REDACTION_MARKER,
  redactText,
  scanBufferForSecrets,
  shannonEntropy,
} from "../server/security/redact";
import { MemorySecretStore } from "../server/security/secrets";
import {
  computeManifestRevision,
  computeRecipientId,
  derivePublicKeyBase64Url,
  generateSigningKeyPair,
  sha256Hex,
  signManifest,
  verifyManifest,
} from "../server/security/signatures";

// Valid Bech32-shaped synthetic age1 public key (age1 + 58 chars from bech32 charset)
const TEST_AGE_RECIPIENT = "age1" + "q".repeat(58);
const TEST_AGE_IDENTITY = "AGE-SECRET-KEY-1" + "Q".repeat(58);
const OTHER_AGE_IDENTITY = "AGE-SECRET-KEY-1" + "R".repeat(58);

function createFakeAgeRunner(keyMap: Map<string, string>): ProcessRunner & {
  invocations: { command: string; args: readonly string[]; stdin?: Uint8Array | string }[];
} {
  const invocations: { command: string; args: readonly string[]; stdin?: Uint8Array | string }[] = [];
  return {
    invocations,
    async run(command, args, options = {}) {
      invocations.push({ command, args: [...args], stdin: options.stdin });
      if (args[0] === "--version") {
        return {
          exitCode: 0,
          signal: null,
          stdout: Buffer.from("v1.2.0\n"),
          stderr: Buffer.alloc(0),
          timedOut: false,
        };
      }
      if (args[0] === "--encrypt" && args[1] === "--recipient") {
        const recipient = args[2];
        const key = createHash("sha256").update(recipient).digest();
        const iv = randomBytes(12);
        const cipher = createCipheriv("aes-256-gcm", key, iv);
        const input = Buffer.isBuffer(options.stdin)
          ? options.stdin
          : Buffer.from(options.stdin ?? "");
        const enc = Buffer.concat([cipher.update(input), cipher.final()]);
        const tag = cipher.getAuthTag();
        return {
          exitCode: 0,
          signal: null,
          stdout: Buffer.concat([Buffer.from("FAKEAGE1"), iv, tag, enc]),
          stderr: Buffer.alloc(0),
          timedOut: false,
        };
      }
      if (args[0] === "--decrypt" && args[1] === "--identity" && args[2] === "-") {
        const cipherPath = args[3];
        const identity = Buffer.isBuffer(options.stdin)
          ? options.stdin.toString("utf8").trim()
          : String(options.stdin ?? "").trim();
        const recipient = keyMap.get(identity);
        if (!recipient) {
          return {
            exitCode: 1,
            signal: null,
            stdout: Buffer.alloc(0),
            stderr: Buffer.from("age: error: no identity matched\n"),
            timedOut: false,
          };
        }
        const blob = await readFile(cipherPath);
        if (blob.length < 8 + 12 + 16 || blob.subarray(0, 8).toString("utf8") !== "FAKEAGE1") {
          return {
            exitCode: 1,
            signal: null,
            stdout: Buffer.alloc(0),
            stderr: Buffer.from("age: error: invalid header\n"),
            timedOut: false,
          };
        }
        const iv = blob.subarray(8, 20);
        const tag = blob.subarray(20, 36);
        const enc = blob.subarray(36);
        try {
          const key = createHash("sha256").update(recipient).digest();
          const decipher = createDecipheriv("aes-256-gcm", key, iv);
          decipher.setAuthTag(tag);
          const dec = Buffer.concat([decipher.update(enc), decipher.final()]);
          return {
            exitCode: 0,
            signal: null,
            stdout: dec,
            stderr: Buffer.alloc(0),
            timedOut: false,
          };
        } catch {
          return {
            exitCode: 1,
            signal: null,
            stdout: Buffer.alloc(0),
            stderr: Buffer.from("age: error: failed to decrypt\n"),
            timedOut: false,
          };
        }
      }
      return {
        exitCode: 2,
        signal: null,
        stdout: Buffer.alloc(0),
        stderr: Buffer.from("unsupported args"),
        timedOut: false,
      };
    },
  };
}

describe("Milestone 1: shared schemas, canonical JSON, paths, and settings", () => {
  it("serializes canonical JSON identically regardless of key insertion order", () => {
    const a = { z: 1, a: { c: true, b: [3, 2, 1] }, m: "hello" };
    const b = { m: "hello", a: { b: [3, 2, 1], c: true }, z: 1 };
    assert.equal(canonicalJson(a), canonicalJson(b));
    assert.throws(() => canonicalJson({ bad: Number.NaN }), TypeError);
  });

  it("truncates UTF-8 strings without splitting surrogate pairs", () => {
    const text = "hello 🚀 world";
    assert.equal(utf8ByteLength("🚀"), 4);
    const truncated = truncateUtf8(text, 9);
    assert.equal(truncated, "hello ");
    assert.ok(utf8ByteLength(truncated) <= 9);
  });

  it("validates manifests, rejects unknown versions and fields, and verifies Ed25519 signatures", () => {
    const kpMac = generateSigningKeyPair();
    const kpRog = generateSigningKeyPair();
    assert.equal(derivePublicKeyBase64Url(kpMac.privateKeyPem), kpMac.publicKeyBase64Url);

    const unsigned: UnsignedCapsuleManifest = {
      version: 1,
      sessionId: randomUUID(),
      sourceHost: "mac",
      parentRev: null,
      generation: 1,
      capturedAt: "2026-12-25T12:00:00.000Z",
      state: "completed",
      codeStatus: "exact",
      recipientId: computeRecipientId(TEST_AGE_RECIPIENT),
      conversation: {
        kind: "conversation",
        sha256: sha256Hex("cipher-conv"),
        bytes: 128,
      },
      bundle: {
        kind: "bundle",
        sha256: sha256Hex("cipher-bundle"),
        bytes: 1024,
      },
    };

    const signed = signManifest(unsigned, kpMac.privateKeyPem);
    assert.deepEqual(capsuleManifestSchema.parse(signed), signed);
    assert.equal(verifyManifest(signed, kpMac.publicKeyBase64Url).ok, true);

    // Wrong signing key rejected
    const wrongKeyResult = verifyManifest(signed, kpRog.publicKeyBase64Url);
    assert.equal(wrongKeyResult.ok, false);
    if (!wrongKeyResult.ok) assert.equal(wrongKeyResult.reason, "BAD_SIGNATURE");

    // Tampered manifest rejected
    const tampered = { ...signed, state: "closed" as const };
    const tamperedResult = verifyManifest(tampered, kpMac.publicKeyBase64Url);
    assert.equal(tamperedResult.ok, false);
    if (!tamperedResult.ok) assert.equal(tamperedResult.reason, "INVALID_REVISION");

    // Unknown version rejected
    const badVersion = capsuleManifestSchema.safeParse({ ...signed, version: 2 });
    assert.equal(badVersion.success, false);

    // Unknown field rejected (strictObject)
    const extraField = capsuleManifestSchema.safeParse({ ...signed, extra: "nope" });
    assert.equal(extraField.success, false);

    // Canonical revision invariance
    const reordered: UnsignedCapsuleManifest = {
      bundle: unsigned.bundle,
      conversation: unsigned.conversation,
      recipientId: unsigned.recipientId,
      codeStatus: unsigned.codeStatus,
      state: unsigned.state,
      capturedAt: unsigned.capturedAt,
      generation: unsigned.generation,
      parentRev: unsigned.parentRev,
      sourceHost: unsigned.sourceHost,
      sessionId: unsigned.sessionId,
      version: 1,
    };
    assert.equal(computeManifestRevision(unsigned), computeManifestRevision(reordered));
  });

  it("enforces CodeSnapshotMeta and ConversationCapsule cross-field invariants", () => {
    const validCode = codeSnapshotMetaSchema.parse({
      version: 1,
      repoId: sha256Hex("github.com/Example/Project"),
      objectFormat: "sha1",
      sourceBranch: "main",
      headState: "attached",
      baseSha: "a".repeat(40),
      headSha: "b".repeat(40),
      indexTree: "c".repeat(40),
      workTree: "d".repeat(40),
      indexCommit: "e".repeat(40),
      workCommit: "f".repeat(40),
      bundle: { kind: "bundle", sha256: sha256Hex("b"), bytes: 256 },
      fingerprint: sha256Hex("fp"),
      workspaceSubdir: "packages/app",
      coverage: "exact",
      untrackedCount: 1,
      unpushedCommitCount: 2,
      excluded: { denied: 0, oversized: 0, sensitive: 0, binary: 0, unsupported: 0 },
      sourceAutoCrlf: "false",
    });
    assert.equal(validCode.coverage, "exact");

    // Excluded > 0 with coverage="exact" must fail
    assert.equal(
      codeSnapshotMetaSchema.safeParse({
        ...validCode,
        excluded: { denied: 1, oversized: 0, sensitive: 0, binary: 0, unsupported: 0 },
      }).success,
      false,
    );

    // Unborn HEAD with non-null headSha must fail
    assert.equal(
      codeSnapshotMetaSchema.safeParse({
        ...validCode,
        headState: "unborn",
        baseSha: null,
      }).success,
      false,
    );

    const capsule = conversationCapsuleSchema.parse({
      version: 1,
      sessionId: randomUUID(),
      sourceHost: "mac",
      sourceOS: "darwin",
      sourceShell: "zsh",
      capturedAt: "2026-12-25T12:00:00.000Z",
      cwd: "${WORKSPACE_ROOT}/packages/app",
      title: "Implement capsule sync",
      objective: "Build encrypted handoff",
      summary: "Milestone 1 complete",
      recentEntries: [
        {
          role: "user",
          turnId: "turn-1",
          text: "Continue in ${WORKSPACE_ROOT}",
          at: "2026-12-25T12:00:00.000Z",
        },
      ],
      pendingItems: ["Run integration tests"],
      lastTurn: { id: "turn-1", state: "completed" },
      code: validCode,
      codeBlockReason: null,
      redactionCount: 0,
    });
    assert.equal(capsule.cwd, "${WORKSPACE_ROOT}/packages/app");
  });

  it("validates host settings defaults, HTTPS endpoints, and storage keys", () => {
    const defaults = hostSettingsSchema.parse({});
    assert.deepEqual(defaults, DEFAULT_HOST_SETTINGS);
    assert.equal(defaults.enabled, false);
    assert.equal(defaults.maxDailyPuts, 4096);
    assert.equal(defaults.maxBlobBytes, MAX_BLOB_BYTES);

    assert.equal(isAgePublicKey(TEST_AGE_RECIPIENT), true);
    assert.equal(isAgePublicKey("not-a-key"), false);
    assert.equal(validateEndpointUrl("https://acc.r2.cloudflarestorage.com"), null);
    assert.notEqual(validateEndpointUrl("http://acc.r2.cloudflarestorage.com"), null);
    assert.equal(validateEndpointUrl("http://127.0.0.1:9000", true), null);
    assert.notEqual(validateEndpointUrl("https://user:pass@acc.r2.cloudflarestorage.com"), null);
    assert.notEqual(validateEndpointUrl("https://acc.r2.cloudflarestorage.com?foo=bar"), null);

    const issues = validateActiveHostSettings(defaults);
    assert.ok(issues.length >= 2);

    const sid = randomUUID();
    const digest = sha256Hex("x");
    assert.equal(storageKeySchema.safeParse(`blobs/${digest}.conversation.age`).success, true);
    assert.equal(storageKeySchema.safeParse(`revisions/${sid}/${digest}.json`).success, true);
    assert.equal(storageKeySchema.safeParse(`manifests/mac/${sid}.json`).success, true);
    assert.equal(storageKeySchema.safeParse("../escape.json").success, false);
  });
});

describe("Milestone 1: path validation and denylist", () => {
  it("rejects traversal, UNC, drive letters, ADS, reserved names, and .git aliases", () => {
    assert.equal(validateRelativePath("src/app.ts").ok, true);
    assert.equal(validateRelativePath("../secret.txt").ok, false);
    assert.equal(validateRelativePath("C:/Users/dev/a.ts").ok, false);
    assert.equal(validateRelativePath("\\\\server\\share\\file").ok, false);
    assert.equal(validateRelativePath("foo/bar:ads").ok, false);
    assert.equal(validateRelativePath("src/CON.txt").ok, false);
    assert.equal(validateRelativePath("src/file.").ok, false);
    assert.equal(validateRelativePath(".git/config").ok, false);
    assert.equal(validateRelativePath("sub/.GIT./config").ok, false);
    assert.equal(isPortablePath("${WORKSPACE_ROOT}"), true);
    assert.equal(isPortablePath("${WORKSPACE_ROOT}/src/index.ts"), true);
    assert.equal(isPortablePath("${WORKSPACE_ROOT}/../escape"), false);
  });

  it("denies sensitive globs case-insensitively and enforces 10,000,000-byte cap", () => {
    const denied = [
      ".env",
      ".env.local",
      "apps/web/.ENV.PRODUCTION",
      "certs/server.pem",
      "keys/private.KEY",
      ".ssh/id_ed25519",
      "certs/bundle.p12",
      "config/my_secret_config.json",
      "auth/apiToken.ts",
      "ops/credentials.yaml",
      "node_modules/pkg/index.js",
      ".paseo/state.json",
      "data/paseo.db",
      "data/paseo.db-wal",
    ];
    for (const p of denied) {
      assert.equal(isDeniedPath(p), true, `Expected ${p} to be denied`);
    }

    assert.equal(checkFileEligibility("src/app.ts", MAX_BLOB_BYTES).allowed, true);
    const oversized = checkFileEligibility("src/app.ts", MAX_BLOB_BYTES + 1);
    assert.equal(oversized.allowed, false);
    if (!oversized.allowed) assert.equal(oversized.reason, "oversized");
  });
});

describe("Milestone 1: content redactor and binary scanner", () => {
  it("redacts known secret patterns and counts redactions deterministically", () => {
    const awsKey = "AKIA" + "IOSFODNN7EXAMPLE";
    const ghToken = "ghp_" + "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8";
    const text = [
      `AWS=${awsKey}`,
      `GitHub=${ghToken}`,
      `Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.payload.sig123456`,
      `DB=postgres://admin:supersecretpass@db.example.com:5432/prod`,
      `Pair=paseo://host.example?token=abcdef1234567890`,
      `Identity=${TEST_AGE_IDENTITY}`,
      `-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEA\n-----END RSA PRIVATE KEY-----`,
    ].join("\n");

    const res = redactText(text);
    assert.ok(res.redactionCount >= 7);
    assert.ok(!res.text.includes(awsKey));
    assert.ok(!res.text.includes(ghToken));
    assert.ok(!res.text.includes("supersecretpass"));
    assert.ok(!res.text.includes(TEST_AGE_IDENTITY));
    assert.ok(!res.text.includes("BEGIN RSA PRIVATE KEY"));
    assert.ok(res.text.includes(REDACTION_MARKER));
  });

  it("detects high-entropy secrets while preserving Git SHAs and age public keys", () => {
    const gitSha1 = "a94a8fe5ccb19ba61c4c0873d391e987982fbbd3";
    const gitSha256 = sha256Hex("commit-content");
    const highEntropySecret = "9fK2mP7xQ4vL8nR1zW5cB6yH3jT0dG2sA9eU4iO8pX7qK+";
    assert.ok(shannonEntropy(highEntropySecret) >= 4.5);

    const text = `commit ${gitSha1}\ndigest ${gitSha256}\nrecipient ${TEST_AGE_RECIPIENT}\nraw ${highEntropySecret}`;
    const res = redactText(text);
    assert.ok(res.text.includes(gitSha1));
    assert.ok(res.text.includes(gitSha256));
    assert.ok(res.text.includes(TEST_AGE_RECIPIENT));
    assert.ok(!res.text.includes(highEntropySecret));
    assert.ok(res.redactionCount >= 1);
  });

  it("allows eligible raw binaries, flags opaque archives, and detects secrets embedded in binaries", () => {
    const eligiblePng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x01, 0x02]);
    const pngScan = scanBufferForSecrets(eligiblePng);
    assert.equal(pngScan.isBinary, true);
    assert.equal(pngScan.opaqueBinary, false);
    assert.equal(pngScan.sensitive, false);

    const zipBytes = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00]);
    const zipScan = scanBufferForSecrets(zipBytes);
    assert.equal(zipScan.opaqueBinary, true);

    const leakyBinary = Buffer.concat([
      Buffer.from([0x00, 0x01, 0x02, 0x00]),
      Buffer.from("AKIAIOSFODNN7EXAMPLE"),
      Buffer.from([0x00, 0xff]),
    ]);
    const leakyScan = scanBufferForSecrets(leakyBinary);
    assert.equal(leakyScan.isBinary, true);
    assert.equal(leakyScan.sensitive, true);
  });
});

describe("Milestone 1: age CLI wrapper", () => {
  it("encrypts with public key only, decrypts via stdin identity without leaking to argv, and rejects wrong key or tampered bytes", async () => {
    const keyMap = new Map([[TEST_AGE_IDENTITY, TEST_AGE_RECIPIENT]]);
    const runner = createFakeAgeRunner(keyMap);
    const cipher = new AgeCipher({ runner });

    const availability = await cipher.checkInstalled();
    assert.equal(availability.installed, true);

    const plaintext = Buffer.from("secret cross-machine payload", "utf8");
    const encrypted = await cipher.encrypt(plaintext, TEST_AGE_RECIPIENT);
    assert.ok(!Buffer.from(encrypted).includes(plaintext));

    const decrypted = await cipher.decrypt(encrypted, TEST_AGE_IDENTITY);
    assert.deepEqual(Buffer.from(decrypted), plaintext);

    // Ensure private identity NEVER appeared in any argv
    for (const inv of runner.invocations) {
      for (const arg of inv.args) {
        assert.ok(!arg.includes(TEST_AGE_IDENTITY), "Private identity must never appear in argv");
      }
    }

    // Wrong identity fails
    await assert.rejects(
      () => cipher.decrypt(encrypted, OTHER_AGE_IDENTITY),
      (err: unknown) => err instanceof CapsuleSyncError && err.code === "AGE_FAILED",
    );

    // Corrupted ciphertext fails
    const corrupted = Uint8Array.from(encrypted);
    corrupted[corrupted.length - 1] ^= 0xff;
    await assert.rejects(
      () => cipher.decrypt(corrupted, TEST_AGE_IDENTITY),
      (err: unknown) => err instanceof CapsuleSyncError && err.code === "AGE_FAILED",
    );
  });

  it("reports AGE_NOT_INSTALLED cleanly when age binary is missing", async () => {
    const missingRunner: ProcessRunner = {
      async run() {
        return {
          exitCode: null,
          signal: null,
          stdout: Buffer.alloc(0),
          stderr: Buffer.alloc(0),
          timedOut: false,
          spawnErrorCode: "ENOENT",
        };
      },
    };
    const cipher = new AgeCipher({ runner: missingRunner });
    const status = await cipher.checkInstalled();
    assert.equal(status.installed, false);
    assert.match(status.diagnostic, /age/i);

    await assert.rejects(
      () => cipher.encrypt(Buffer.from("hi"), TEST_AGE_RECIPIENT),
      (err: unknown) => err instanceof CapsuleSyncError && err.code === "AGE_NOT_INSTALLED",
    );
  });
});

describe("Milestone 1: secret stores (Memory, macOS Keychain mock, Windows DPAPI)", () => {
  it("supports CRUD in MemorySecretStore", async () => {
    const store = new MemorySecretStore();
    assert.equal(await store.has("accessKeyId"), false);
    await store.write("accessKeyId", Buffer.from("key-123"));
    assert.equal(await store.has("accessKeyId"), true);
    assert.equal((await store.read("accessKeyId")).toString("utf8"), "key-123");
    await store.remove("accessKeyId");
    assert.equal(await store.has("accessKeyId"), false);
    await assert.rejects(
      () => store.read("accessKeyId"),
      (err: unknown) => err instanceof CapsuleSyncError && err.code === "SECRET_MISSING",
    );
  });

  it("writes macOS Keychain secrets via stdin (-i) and never via argv", async () => {
    const stored = new Map<string, string>();
    const argvLog: (readonly string[])[] = [];
    const runner: ProcessRunner = {
      async run(_cmd, args, opts = {}) {
        argvLog.push([...args]);
        if (args[0] === "-i") {
          const line = String(opts.stdin ?? "").trim();
          const match = /^add-generic-password -U -s (\S+) -a (\S+) -w (\S+)$/.exec(line);
          assert.ok(match, `Unexpected interactive command: ${line}`);
          stored.set(`${match[1]}::${match[2]}`, match[3]);
          return { exitCode: 0, signal: null, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), timedOut: false };
        }
        if (args[0] === "find-generic-password") {
          const account = args[args.indexOf("-a") + 1];
          const service = args[args.indexOf("-s") + 1];
          const val = stored.get(`${service}::${account}`);
          if (!val) {
            return { exitCode: 44, signal: null, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), timedOut: false };
          }
          const withPass = args.includes("-w");
          return {
            exitCode: 0,
            signal: null,
            stdout: withPass ? Buffer.from(val + "\n") : Buffer.alloc(0),
            stderr: Buffer.alloc(0),
            timedOut: false,
          };
        }
        if (args[0] === "delete-generic-password") {
          const account = args[args.indexOf("-a") + 1];
          const service = args[args.indexOf("-s") + 1];
          stored.delete(`${service}::${account}`);
          return { exitCode: 0, signal: null, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), timedOut: false };
        }
        return { exitCode: 1, signal: null, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), timedOut: false };
      },
    };

    const store = new MacKeychainSecretStore({ hostId: "mac", runner });
    const secretVal = "top-secret-r2-value-!@#";
    await store.write("secretAccessKey", Buffer.from(secretVal, "utf8"));
    assert.equal(await store.has("secretAccessKey"), true);
    assert.equal((await store.read("secretAccessKey")).toString("utf8"), secretVal);

    for (const argv of argvLog) {
      for (const arg of argv) {
        assert.ok(!arg.includes(secretVal), "Keychain secret must never appear in argv");
      }
    }

    await store.remove("secretAccessKey");
    assert.equal(await store.has("secretAccessKey"), false);
  });

  it("round-trips secrets using WindowsDpapiSecretStore (real DPAPI on win32)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "paseo-dpapi-test-"));
    const dpapiFile = join(dir, "test.secrets.dpapi");
    try {
      const store =
        process.platform === "win32"
          ? new WindowsDpapiSecretStore({ filePath: dpapiFile })
          : new WindowsDpapiSecretStore({
              filePath: dpapiFile,
              runner: {
                async run(_cmd, args, opts = {}) {
                  const script = args[args.length - 1];
                  const input = String(opts.stdin ?? "").trim();
                  const out = script.includes("Unprotect")
                    ? Buffer.from(input, "base64").toString("utf8").replace(/^DPAPI:/, "")
                    : Buffer.from(`DPAPI:${input}`, "utf8").toString("base64");
                  return {
                    exitCode: 0,
                    signal: null,
                    stdout: Buffer.from(out),
                    stderr: Buffer.alloc(0),
                    timedOut: false,
                  };
                },
              },
            });

      const secretValue = "synthetic-dpapi-secret-value-42";
      assert.equal(await store.has("ageIdentity"), false);
      await store.write("ageIdentity", Buffer.from(secretValue, "utf8"));
      assert.equal(await store.has("ageIdentity"), true);

      // Persisted file on disk must NOT contain plaintext secret
      const onDisk = await readFile(dpapiFile, "utf8");
      assert.ok(!onDisk.includes(secretValue), "DPAPI file on disk must never contain plaintext");

      const recovered = (await store.read("ageIdentity")).toString("utf8");
      assert.equal(recovered, secretValue);

      await store.remove("ageIdentity");
      assert.equal(await store.has("ageIdentity"), false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
