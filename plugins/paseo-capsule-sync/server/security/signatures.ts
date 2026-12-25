import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify } from "node:crypto";
import { canonicalJson } from "../../shared/canonical";
import {
  capsuleManifestSchema,
  type CapsuleManifest,
  type Digest,
  type UnsignedCapsuleManifest,
} from "../../shared/schemas";

const REVISION_DOMAIN = "paseo-capsule-sync/revision/v1\n";
const MANIFEST_SIGN_DOMAIN = "paseo-capsule-sync/manifest/v1\n";

export function sha256Hex(data: Uint8Array | string): Digest {
  return createHash("sha256").update(data).digest("hex");
}

export function computeRecipientId(agePublicKey: string): Digest {
  return sha256Hex(agePublicKey.trim());
}

export function computeManifestRevision(unsigned: UnsignedCapsuleManifest): Digest {
  const payload = REVISION_DOMAIN + canonicalJson(unsigned);
  return sha256Hex(payload);
}

export interface SigningKeyPair {
  publicKeyBase64Url: string;
  privateKeyPem: string;
}

export function generateSigningKeyPair(): SigningKeyPair {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const spkiDer = publicKey.export({ type: "spki", format: "der" });
  const privateKeyPem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  return {
    publicKeyBase64Url: Buffer.from(spkiDer).toString("base64url"),
    privateKeyPem,
  };
}

export function derivePublicKeyBase64Url(privateKeyPem: string): string {
  const priv = createPrivateKey(privateKeyPem);
  const pub = createPublicKey(priv);
  const spkiDer = pub.export({ type: "spki", format: "der" });
  return Buffer.from(spkiDer).toString("base64url");
}

export function publicKeyFingerprint(publicKeyBase64Url: string): string {
  return sha256Hex(publicKeyBase64Url).slice(0, 16);
}

export function signManifest(
  unsigned: UnsignedCapsuleManifest,
  privateKeyPem: string,
): CapsuleManifest {
  const rev = computeManifestRevision(unsigned);
  const message = Buffer.from(MANIFEST_SIGN_DOMAIN + rev, "utf8");
  const key = createPrivateKey(privateKeyPem);
  const sig = sign(null, message, key).toString("base64url");
  return capsuleManifestSchema.parse({
    ...unsigned,
    rev,
    signature: sig,
  });
}

export type ManifestVerifyResult =
  | { ok: true }
  | { ok: false; reason: "INVALID_SCHEMA" | "INVALID_REVISION" | "UNTRUSTED_SIGNER" | "BAD_SIGNATURE" };

export function verifyManifest(
  manifest: CapsuleManifest,
  trustedPublicKeyBase64Url: string | null | undefined,
): ManifestVerifyResult {
  const parsed = capsuleManifestSchema.safeParse(manifest);
  if (!parsed.success) {
    return { ok: false, reason: "INVALID_SCHEMA" };
  }
  const { rev, signature, ...unsigned } = parsed.data;
  const expectedRev = computeManifestRevision(unsigned);
  if (expectedRev !== rev) {
    return { ok: false, reason: "INVALID_REVISION" };
  }
  if (!trustedPublicKeyBase64Url) {
    return { ok: false, reason: "UNTRUSTED_SIGNER" };
  }
  try {
    const spkiDer = Buffer.from(trustedPublicKeyBase64Url, "base64url");
    const pubKey = createPublicKey({ key: spkiDer, format: "der", type: "spki" });
    const message = Buffer.from(MANIFEST_SIGN_DOMAIN + rev, "utf8");
    const sigBytes = Buffer.from(signature, "base64url");
    if (sigBytes.length !== 64) {
      return { ok: false, reason: "BAD_SIGNATURE" };
    }
    const valid = verify(null, message, pubKey, sigBytes);
    return valid ? { ok: true } : { ok: false, reason: "BAD_SIGNATURE" };
  } catch {
    return { ok: false, reason: "BAD_SIGNATURE" };
  }
}
