import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { CapsuleSyncError } from "../shared/errors";
import type { CapsuleManifest, HostId, UnsignedCapsuleManifest, UUID } from "../shared/schemas";
import {
  computeRecipientId,
  generateSigningKeyPair,
  sha256Hex,
  signManifest,
} from "../server/security/signatures";
import { BillingCircuitBreaker } from "../server/storage/circuit-breaker";
import { LocalDirSnapshotStore } from "../server/storage/local-dir";
import { PersistentUploadQueue } from "../server/storage/queue";
import { RevisionAncestryTracker } from "../server/storage/revisions";
import { parseListObjectsV2Xml, S3SnapshotStore } from "../server/storage/s3";
import { awsUriEncode, signAwsV4Request } from "../server/storage/sigv4";
import { ConflictError, InMemorySnapshotStore, type SnapshotStore } from "../server/storage/store";

const TEST_RECIPIENT = "age1" + "q".repeat(58);
const TEST_RECIPIENT_2 = "age1" + "r".repeat(58);

function makeSignedManifest(
  opts: {
    sessionId: UUID;
    sourceHost: HostId;
    parentRev: string | null;
    generation: number;
    capturedAt?: string;
    codeStatus?: "none" | "exact" | "filtered" | "blocked";
    convPayload?: string;
    bundlePayload?: string | null;
  },
  privateKeyPem: string,
): { manifest: CapsuleManifest; convBytes: Uint8Array; bundleBytes: Uint8Array | null } {
  const convBytes = new Uint8Array(Buffer.from(opts.convPayload ?? `conv-g${opts.generation}-${opts.sourceHost}`, "utf8"));
  const bundleBytes =
    opts.bundlePayload === null
      ? null
      : new Uint8Array(Buffer.from(opts.bundlePayload ?? `bundle-g${opts.generation}-${opts.sourceHost}`, "utf8"));

  const unsigned: UnsignedCapsuleManifest = {
    version: 1,
    sessionId: opts.sessionId,
    sourceHost: opts.sourceHost,
    parentRev: opts.parentRev,
    generation: opts.generation,
    capturedAt: opts.capturedAt ?? `2026-12-25T12:00:0${opts.generation}.000Z`,
    state: "completed",
    codeStatus: opts.codeStatus ?? "exact",
    recipientId: computeRecipientId(TEST_RECIPIENT),
    conversation: {
      kind: "conversation",
      sha256: sha256Hex(convBytes),
      bytes: convBytes.byteLength,
    },
    bundle: bundleBytes
      ? {
          kind: "bundle",
          sha256: sha256Hex(bundleBytes),
          bytes: bundleBytes.byteLength,
        }
      : null,
  };
  return {
    manifest: signManifest(unsigned, privateKeyPem),
    convBytes,
    bundleBytes,
  };
}

function escapeXml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

async function readIncomingBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

describe("Milestone 3: AWS SigV4 signing and S3SnapshotStore against local HTTP mock server", () => {
  it("computes deterministic SigV4 signatures, canonical URI encoding, and signed conditional headers", () => {
    assert.equal(awsUriEncode("hello world/a~b-c_d.e", false), "hello%20world/a~b-c_d.e");
    assert.equal(awsUriEncode("foo+bar/baz", true), "foo%2Bbar%2Fbaz");

    const url = new URL("https://acc123.r2.cloudflarestorage.com/my-bucket/paseo-capsule-sync/v1/blobs/test%20file.age?list-type=2&prefix=manifests%2F");
    const signed = signAwsV4Request({
      method: "PUT",
      url,
      region: "auto",
      service: "s3",
      headers: {
        "if-match": '"etag-123"',
        "content-type": "application/octet-stream",
      },
      body: new Uint8Array(Buffer.from("payload", "utf8")),
      credentials: {
        accessKeyId: "AKIAEXAMPLEACCESSKEY",
        secretAccessKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY",
      },
      now: new Date("2026-12-25T10:20:30.000Z"),
    });

    assert.equal(signed.amzDate, "20261225T102030Z");
    assert.match(
      signed.authorization,
      /^AWS4-HMAC-SHA256 Credential=AKIAEXAMPLEACCESSKEY\/20261225\/auto\/s3\/aws4_request, SignedHeaders=content-type;host;if-match;x-amz-content-sha256;x-amz-date, Signature=[0-9a-f]{64}$/,
    );
    assert.ok(signed.canonicalRequest.includes('if-match:"etag-123"\n'));
    assert.ok(signed.canonicalRequest.includes("list-type=2&prefix=manifests%2F"));
  });

  it("rejects DTDs, entities, and malformed XML in ListObjectsV2 parser", () => {
    assert.throws(
      () => parseListObjectsV2Xml('<!DOCTYPE foo [<!ENTITY xxe "bad">]><ListBucketResult></ListBucketResult>'),
      (err: unknown) => err instanceof CapsuleSyncError && err.code === "INTEGRITY",
    );
    assert.throws(
      () => parseListObjectsV2Xml("<NotS3></NotS3>"),
      (err: unknown) => err instanceof CapsuleSyncError && err.code === "INTEGRITY",
    );
  });

  it("verifies real AWS SigV4 requests, pagination, HTTP 412 If-Match conflicts, and redirect blocking over HTTP", async () => {
    const creds = {
      accessKeyId: "R2TESTACCESSKEY12345",
      secretAccessKey: "r2-test-secret-access-key-9876543210",
    };
    const bucket = "capsules-test";
    const region = "auto";
    const objects = new Map<string, { body: Buffer; etag: string }>();
    let verifiedAuthCount = 0;
    let triggerRedirectOnce = false;

    const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
      const body = await readIncomingBody(req);
      const url = new URL(req.url ?? "/", `http://${req.headers.host}`);

      // Verify AWS SigV4 header & recompute signature server-side.
      const authHeader = String(req.headers.authorization ?? "");
      const amzDate = String(req.headers["x-amz-date"] ?? "");
      const match = /^AWS4-HMAC-SHA256 Credential=([^/]+)\/(\d{8})\/([^/]+)\/s3\/aws4_request, SignedHeaders=([^,]+), Signature=([0-9a-f]{64})$/.exec(
        authHeader,
      );
      if (!match || match[1] !== creds.accessKeyId || match[3] !== region) {
        res.writeHead(403).end("Forbidden");
        return;
      }

      const signedHeaderNames = match[4].split(";");
      const passedHeaders: Record<string, string> = {};
      for (const h of signedHeaderNames) {
        if (h === "host" || h === "x-amz-date" || h === "x-amz-content-sha256") continue;
        const val = req.headers[h];
        if (typeof val === "string") passedHeaders[h] = val;
      }
      const parsedDate = new Date(
        `${amzDate.slice(0, 4)}-${amzDate.slice(4, 6)}-${amzDate.slice(6, 8)}T${amzDate.slice(9, 11)}:${amzDate.slice(11, 13)}:${amzDate.slice(13, 15)}.000Z`,
      );
      const expected = signAwsV4Request({
        method: (req.method ?? "GET") as "GET" | "HEAD" | "PUT",
        url,
        region,
        service: "s3",
        headers: passedHeaders,
        body: new Uint8Array(body),
        credentials: creds,
        now: parsedDate,
      });
      if (expected.authorization !== authHeader) {
        res.writeHead(403).end("SignatureDoesNotMatch");
        return;
      }
      verifiedAuthCount += 1;

      if (triggerRedirectOnce) {
        triggerRedirectOnce = false;
        res.writeHead(302, { location: "https://evil.example/steal" }).end();
        return;
      }

      const pathParts = url.pathname.replace(/^\/+/, "").split("/");
      if (pathParts[0] !== bucket) {
        res.writeHead(404).end("NoSuchBucket");
        return;
      }

      // ListObjectsV2 with page size 1 to verify pagination.
      if (req.method === "GET" && url.searchParams.get("list-type") === "2") {
        const prefix = url.searchParams.get("prefix") ?? "";
        const token = url.searchParams.get("continuation-token") ?? "";
        const matching = [...objects.keys()].filter((k) => k.startsWith(prefix)).sort();
        const start = token ? matching.findIndex((k) => k > token) : 0;
        const slice = start === -1 ? [] : matching.slice(start, start + 1);
        const isTruncated = start !== -1 && start + 1 < matching.length;
        const nextToken = isTruncated ? slice[slice.length - 1] : "";
        const xml =
          `<?xml version="1.0" encoding="UTF-8"?>` +
          `<ListBucketResult>` +
          `<IsTruncated>${isTruncated ? "true" : "false"}</IsTruncated>` +
          (nextToken ? `<NextContinuationToken>${escapeXml(nextToken)}</NextContinuationToken>` : "") +
          slice.map((k) => `<Contents><Key>${escapeXml(k)}</Key></Contents>`).join("") +
          `</ListBucketResult>`;
        res.writeHead(200, { "content-type": "application/xml" }).end(xml);
        return;
      }

      const key = pathParts.slice(1).map((p) => decodeURIComponent(p)).join("/");
      const existing = objects.get(key);

      if (req.method === "HEAD") {
        if (!existing) {
          res.writeHead(404).end();
          return;
        }
        res
          .writeHead(200, {
            etag: existing.etag,
            "content-length": String(existing.body.byteLength),
          })
          .end();
        return;
      }

      if (req.method === "GET") {
        if (!existing) {
          res.writeHead(404).end();
          return;
        }
        res.writeHead(200, { etag: existing.etag }).end(existing.body);
        return;
      }

      if (req.method === "PUT") {
        const ifNoneMatch = req.headers["if-none-match"];
        const ifMatch = req.headers["if-match"];
        if (ifNoneMatch === "*" && existing) {
          res.writeHead(412, { etag: existing.etag }).end("PreconditionFailed");
          return;
        }
        if (typeof ifMatch === "string" && (!existing || existing.etag !== ifMatch)) {
          res.writeHead(412, existing ? { etag: existing.etag } : undefined).end("PreconditionFailed");
          return;
        }
        const etag = `"${sha256Hex(body)}"`;
        objects.set(key, { body, etag });
        res.writeHead(200, { etag }).end();
        return;
      }

      res.writeHead(405).end();
    });

    await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
    const addr = server.address();
    assert.ok(addr && typeof addr === "object");
    const endpoint = `http://127.0.0.1:${addr.port}`;

    try {
      const store = new S3SnapshotStore({
        endpoint,
        bucket,
        region,
        prefix: "paseo-capsule-sync/v1",
        allowLoopbackHttp: true,
        getCredentials: async () => creds,
      });

      const kpMac = generateSigningKeyPair();
      const s1 = randomUUID() as UUID;
      const s2 = randomUUID() as UUID;
      const m1 = makeSignedManifest(
        { sessionId: s1, sourceHost: "mac", parentRev: null, generation: 1 },
        kpMac.privateKeyPem,
      );
      const m1v2 = makeSignedManifest(
        { sessionId: s1, sourceHost: "mac", parentRev: m1.manifest.rev, generation: 2 },
        kpMac.privateKeyPem,
      );
      const m2 = makeSignedManifest(
        { sessionId: s2, sourceHost: "mac", parentRev: null, generation: 1 },
        kpMac.privateKeyPem,
      );

      // Put blob + head + get
      await store.putBlob("conversation", m1.manifest.conversation.sha256, m1.convBytes);
      const head = await store.headBlob("conversation", m1.manifest.conversation.sha256);
      assert.equal(head?.bytes, m1.convBytes.byteLength);
      const gotBlob = await store.getBlob("conversation", m1.manifest.conversation.sha256);
      assert.deepEqual(gotBlob?.body, m1.convBytes);

      // Put manifest with create condition, then verify duplicate create throws ConflictError (HTTP 412)
      const info1 = await store.putManifest(m1.manifest, { type: "create" });
      await assert.rejects(
        () => store.putManifest(m1.manifest, { type: "create" }),
        (err: unknown) => err instanceof ConflictError && err.code === "CONFLICT",
      );

      // Wrong ETag throws ConflictError (HTTP 412)
      await assert.rejects(
        () => store.putManifest(m1v2.manifest, { type: "match", etag: '"wrong-etag"' }),
        (err: unknown) => err instanceof ConflictError && err.code === "CONFLICT",
      );

      // Correct ETag succeeds
      await store.putManifest(m1v2.manifest, { type: "match", etag: info1.etag });
      await store.putManifest(m2.manifest, { type: "create" });

      // Paginated listManifests returns both sessions
      const keys = await store.listManifests("mac");
      assert.equal(keys.length, 2);

      // Redirect response is rejected rather than followed
      triggerRedirectOnce = true;
      await assert.rejects(
        () => store.listManifests("mac"),
        (err: unknown) => err instanceof CapsuleSyncError && err.code === "STORAGE_UNAVAILABLE",
      );

      assert.ok(verifiedAuthCount >= 8);
    } finally {
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    }
  });
});

describe("Milestone 3: LocalDirSnapshotStore parity", () => {
  it("supports atomic writes, ETag CAS conflicts, and paginated listing with no leftover .tmp files", async () => {
    const dir = await mkdtemp(join(tmpdir(), "paseo-local-store-"));
    try {
      const store = new LocalDirSnapshotStore({ directory: dir, pageSize: 1 });
      const kpMac = generateSigningKeyPair();
      const s1 = randomUUID() as UUID;
      const s2 = randomUUID() as UUID;
      const m1 = makeSignedManifest(
        { sessionId: s1, sourceHost: "mac", parentRev: null, generation: 1 },
        kpMac.privateKeyPem,
      );
      const m1v2 = makeSignedManifest(
        { sessionId: s1, sourceHost: "mac", parentRev: m1.manifest.rev, generation: 2 },
        kpMac.privateKeyPem,
      );
      const m2 = makeSignedManifest(
        { sessionId: s2, sourceHost: "mac", parentRev: null, generation: 1 },
        kpMac.privateKeyPem,
      );

      await store.putBlob("conversation", m1.manifest.conversation.sha256, m1.convBytes);
      const fetchedBlob = await store.getBlob("conversation", m1.manifest.conversation.sha256);
      assert.deepEqual(fetchedBlob?.body, m1.convBytes);

      const first = await store.putManifest(m1.manifest, { type: "create" });
      await assert.rejects(
        () => store.putManifest(m1.manifest, { type: "create" }),
        (err: unknown) => err instanceof ConflictError,
      );
      await assert.rejects(
        () => store.putManifest(m1v2.manifest, { type: "match", etag: '"stale"' }),
        (err: unknown) => err instanceof ConflictError,
      );

      await store.putManifest(m1v2.manifest, { type: "match", etag: first.etag });
      await store.putManifest(m2.manifest, { type: "create" });

      const listed = await store.listManifests("mac");
      assert.equal(listed.length, 2);

      const manifestDirFiles = await readdir(join(dir, "paseo-capsule-sync", "v1", "manifests", "mac"));
      assert.ok(manifestDirFiles.every((f) => !f.startsWith(".tmp-")));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("Milestone 3: Revision ancestry and fork detection", () => {
  it("classifies identical, peer_ahead, local_ahead, diverged, missing parent, rollback, and untrusted states", async () => {
    const store = new InMemorySnapshotStore();
    const kpMac = generateSigningKeyPair();
    const kpRog = generateSigningKeyPair();
    const trusted = { mac: kpMac.publicKeyBase64Url, rog: kpRog.publicKeyBase64Url };
    const tracker = new RevisionAncestryTracker();
    const sessionId = randomUUID() as UUID;

    // R1 (mac) -> R2 (mac) -> R3 (rog)
    //                      -> R4 (mac)  [fork!]
    const r1 = makeSignedManifest({ sessionId, sourceHost: "mac", parentRev: null, generation: 1 }, kpMac.privateKeyPem);
    const r2 = makeSignedManifest({ sessionId, sourceHost: "mac", parentRev: r1.manifest.rev, generation: 2 }, kpMac.privateKeyPem);
    const r3 = makeSignedManifest({ sessionId, sourceHost: "rog", parentRev: r2.manifest.rev, generation: 3 }, kpRog.privateKeyPem);
    const r4 = makeSignedManifest({ sessionId, sourceHost: "mac", parentRev: r2.manifest.rev, generation: 3, convPayload: "mac-fork" }, kpMac.privateKeyPem);

    await store.putRevision(r1.manifest);
    await store.putRevision(r2.manifest);
    await store.putRevision(r3.manifest);
    await store.putRevision(r4.manifest);

    // Identical
    const identical = await tracker.classify(store, trusted, r2.manifest, r2.manifest);
    assert.equal(identical.relation, "identical");
    assert.equal(identical.badgeStatus, "synced");

    // Peer ahead (local at R2, peer at R3)
    const peerAhead = await tracker.classify(store, trusted, r2.manifest, r3.manifest);
    assert.equal(peerAhead.relation, "peer_ahead");
    assert.equal(peerAhead.commonAncestor, r2.manifest.rev);

    // Local ahead (local at R3, peer at R2)
    const localAhead = await tracker.classify(store, trusted, r3.manifest, r2.manifest);
    assert.equal(localAhead.relation, "local_ahead");

    // Diverged (local at R4, peer at R3, common ancestor R2)
    const diverged = await tracker.classify(store, trusted, r4.manifest, r3.manifest);
    assert.equal(diverged.relation, "diverged");
    assert.equal(diverged.badgeStatus, "diverged");
    assert.equal(diverged.commonAncestor, r2.manifest.rev);

    // Rollback detection
    tracker.recordAcceptedHead(r4.manifest);
    const rollback = await tracker.classify(store, trusted, r1.manifest, r3.manifest);
    assert.equal(rollback.relation, "rollback_blocked");
    assert.equal(rollback.badgeStatus, "blocked");

    // Missing ancestry record
    const orphanSession = randomUUID() as UUID;
    const orphanChild = makeSignedManifest(
      { sessionId: orphanSession, sourceHost: "rog", parentRev: sha256Hex("missing-parent"), generation: 2 },
      kpRog.privateKeyPem,
    );
    const orphanLocal = makeSignedManifest(
      { sessionId: orphanSession, sourceHost: "mac", parentRev: null, generation: 1 },
      kpMac.privateKeyPem,
    );
    const missing = await tracker.classify(store, trusted, orphanLocal.manifest, orphanChild.manifest);
    assert.equal(missing.relation, "ancestry_unknown");

    // Untrusted key
    const untrusted = await tracker.classify(store, { mac: null, rog: null }, r1.manifest, null);
    assert.equal(untrusted.relation, "untrusted");
  });
});

describe("Milestone 3: Persistent offline retry queue & billing circuit breaker", () => {
  it("persists encrypted entries across restarts, drains in dependency order, and enforces PUT budget & circuit breaker", async () => {
    const dir = await mkdtemp(join(tmpdir(), "paseo-queue-test-"));
    const journalPath = join(dir, "capsule-sync-queue.json");
    const blobsDir = join(dir, "blobs");

    try {
      let nowMs = Date.parse("2026-12-25T23:59:50.000Z");
      const kpMac = generateSigningKeyPair();
      const sessionId = randomUUID() as UUID;
      const m1 = makeSignedManifest(
        { sessionId, sourceHost: "mac", parentRev: null, generation: 1 },
        kpMac.privateKeyPem,
      );
      const m2 = makeSignedManifest(
        { sessionId, sourceHost: "mac", parentRev: m1.manifest.rev, generation: 2 },
        kpMac.privateKeyPem,
      );

      // 1. Enqueue while offline in Queue Instance #1.
      const breaker1 = new BillingCircuitBreaker({ maxDailyPuts: 10, now: () => nowMs });
      const queue1 = new PersistentUploadQueue({
        journalPath,
        blobsDir,
        breaker: breaker1,
        now: () => nowMs,
      });
      await queue1.enqueue({
        manifest: m1.manifest,
        conversationCiphertext: m1.convBytes,
        bundleCiphertext: m1.bundleBytes,
      });
      await queue1.enqueue({
        manifest: m2.manifest,
        conversationCiphertext: m2.convBytes,
        bundleCiphertext: m2.bundleBytes,
      });
      assert.equal(queue1.getEntries().length, 2);

      // 2. Simulate daemon restart -> Queue Instance #2 reloads journal & drains to store.
      const store = new InMemorySnapshotStore();
      const breaker2 = new BillingCircuitBreaker({ maxDailyPuts: 10, now: () => nowMs });
      const queue2 = new PersistentUploadQueue({
        journalPath,
        blobsDir,
        breaker: breaker2,
        now: () => nowMs,
      });
      const drainRes = await queue2.drain(store);
      assert.equal(drainRes.published, 2);
      assert.equal(drainRes.remaining, 0);

      // Remote store now has latest manifest m2, both revisions, and both blob sets.
      const remoteHead = await store.getManifest("mac", sessionId);
      assert.equal(remoteHead?.manifest.rev, m2.manifest.rev);
      assert.ok(await store.getRevision(sessionId, m1.manifest.rev));
      assert.ok(await store.getRevision(sessionId, m2.manifest.rev));

      // Cached blobs were pruned after acknowledgement.
      assert.equal((await readdir(blobsDir)).length, 0);

      // 3. Budget exhaustion + UTC day rollover.
      const tightBreaker = new BillingCircuitBreaker({ maxDailyPuts: 2, now: () => nowMs });
      tightBreaker.reservePut();
      tightBreaker.reservePut();
      assert.throws(
        () => tightBreaker.reservePut(),
        (err: unknown) => err instanceof CapsuleSyncError && err.code === "BUDGET_EXHAUSTED",
      );
      // Advance past UTC midnight -> budget resets cleanly.
      nowMs = Date.parse("2026-12-26T00:00:05.000Z");
      tightBreaker.reservePut();
      assert.equal(tightBreaker.getBudgetSnapshot().putsReserved, 1);

      // 4. Circuit breaker opens after 5 consecutive transient failures and probes after cooldown.
      const cb = new BillingCircuitBreaker({
        maxDailyPuts: 100,
        failureThreshold: 5,
        cooldownMs: 30_000,
        now: () => nowMs,
      });
      for (let i = 0; i < 5; i += 1) cb.recordTransientFailure();
      assert.equal(cb.getCircuitState(), "open");
      assert.throws(
        () => cb.reservePut(),
        (err: unknown) => err instanceof CapsuleSyncError && err.code === "CIRCUIT_OPEN",
      );
      nowMs += 31_000;
      assert.equal(cb.getCircuitState(), "half-open");
      cb.reservePut();
      cb.recordSuccess();
      assert.equal(cb.getCircuitState(), "closed");

      // 5. Deduplication cache isolates recipient rotations.
      const rId1 = computeRecipientId(TEST_RECIPIENT);
      const rId2 = computeRecipientId(TEST_RECIPIENT_2);
      const fp = sha256Hex("same-content");
      cb.rememberDedupe(rId1, "bundle", fp, { kind: "bundle", sha256: sha256Hex("ct1"), bytes: 100 });
      assert.ok(cb.lookupDedupe(rId1, "bundle", fp));
      assert.equal(cb.lookupDedupe(rId2, "bundle", fp), null);

      // 6. Transient outage during drain leaves entries queued for retry with backoff.
      const failingStore: SnapshotStore = {
        ...store,
        head: async () => null,
        headBlob: async () => null,
        put: async () => {
          throw new CapsuleSyncError("STORAGE_UNAVAILABLE", "offline", true);
        },
        putBlob: async () => {
          throw new CapsuleSyncError("STORAGE_UNAVAILABLE", "offline", true);
        },
        putRevision: async () => {
          throw new CapsuleSyncError("STORAGE_UNAVAILABLE", "offline", true);
        },
        putManifest: async () => {
          throw new CapsuleSyncError("STORAGE_UNAVAILABLE", "offline", true);
        },
        get: store.get.bind(store),
        getBlob: store.getBlob.bind(store),
        getRevision: store.getRevision.bind(store),
        getManifest: store.getManifest.bind(store),
        list: store.list.bind(store),
        listManifests: store.listManifests.bind(store),
      };
      const m3 = makeSignedManifest(
        { sessionId, sourceHost: "mac", parentRev: m2.manifest.rev, generation: 3 },
        kpMac.privateKeyPem,
      );
      await queue2.enqueue({
        manifest: m3.manifest,
        conversationCiphertext: m3.convBytes,
        bundleCiphertext: m3.bundleBytes,
      });
      const failedDrain = await queue2.drain(failingStore);
      assert.equal(failedDrain.published, 0);
      assert.equal(failedDrain.remaining, 1);
      assert.equal(failedDrain.lastError?.code, "STORAGE_UNAVAILABLE");

      // Reconnect -> force retry succeeds.
      const recovered = await queue2.drain(store, { force: true });
      assert.equal(recovered.published, 1);
      assert.equal(recovered.remaining, 0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
