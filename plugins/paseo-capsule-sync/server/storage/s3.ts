import { CapsuleSyncError } from "../../shared/errors";
import { MAX_BLOB_BYTES } from "../../shared/schemas";
import { validateEndpointUrl } from "../../shared/settings";
import { signAwsV4Request, type SigV4Credentials } from "./sigv4";
import {
  assertValidListPrefix,
  assertValidStorageKey,
  BaseSnapshotStore,
  ConflictError,
  type ListPage,
  type ObjectInfo,
  type StoredObject,
  type WriteCondition,
} from "./store";

export interface S3SnapshotStoreOptions {
  endpoint: string;
  bucket: string;
  region?: string;
  prefix?: string;
  getCredentials: () => Promise<SigV4Credentials>;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  allowLoopbackHttp?: boolean;
  maxResponseBytes?: number;
}

const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_LIST_XML_BYTES = 2 * 1024 * 1024;

function safeFromCodePoint(code: number, fallback: string): string {
  if (!Number.isInteger(code) || code < 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) {
    return fallback;
  }
  return String.fromCodePoint(code);
}

function decodeXmlEntities(text: string): string {
  return text.replace(/&(amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);/g, (full, ent: string) => {
    switch (ent) {
      case "amp":
        return "&";
      case "lt":
        return "<";
      case "gt":
        return ">";
      case "quot":
        return '"';
      case "apos":
        return "'";
      default: {
        if (ent.startsWith("#x")) {
          const code = Number.parseInt(ent.slice(2), 16);
          return safeFromCodePoint(code, full);
        }
        if (ent.startsWith("#")) {
          const code = Number.parseInt(ent.slice(1), 10);
          return safeFromCodePoint(code, full);
        }
        return full;
      }
    }
  });
}

/**
 * Restricted ListObjectsV2 XML parser: rejects DTDs, entity declarations, and malformed tags.
 */
export function parseListObjectsV2Xml(xml: string): {
  keys: string[];
  isTruncated: boolean;
  nextContinuationToken: string | null;
} {
  if (xml.length > MAX_LIST_XML_BYTES) {
    throw new CapsuleSyncError("INTEGRITY", "S3 ListObjectsV2 response exceeded maximum XML size.");
  }
  if (/<!DOCTYPE|<!ENTITY/i.test(xml)) {
    throw new CapsuleSyncError("INTEGRITY", "Rejected S3 XML containing DTD or entity declaration.");
  }
  if (!/<ListBucketResult(?:\s|>)/.test(xml) || !/<\/ListBucketResult>/.test(xml)) {
    throw new CapsuleSyncError("INTEGRITY", "Malformed S3 ListObjectsV2 XML response.");
  }

  const keys: string[] = [];
  const keyRegex = /<Contents>[\s\S]*?<Key>([\s\S]*?)<\/Key>[\s\S]*?<\/Contents>/g;
  let match: RegExpExecArray | null;
  while ((match = keyRegex.exec(xml)) !== null) {
    keys.push(decodeXmlEntities(match[1]));
  }

  const truncMatch = /<IsTruncated>(true|false)<\/IsTruncated>/i.exec(xml);
  const isTruncated = truncMatch ? truncMatch[1].toLowerCase() === "true" : false;

  const tokenMatch = /<NextContinuationToken>([\s\S]*?)<\/NextContinuationToken>/.exec(xml);
  const nextContinuationToken =
    isTruncated && tokenMatch ? decodeXmlEntities(tokenMatch[1]) : null;

  return { keys, isTruncated, nextContinuationToken };
}

async function readBoundedBody(response: Response, maxBytes: number): Promise<Uint8Array> {
  const contentLength = response.headers.get("content-length");
  if (contentLength && Number(contentLength) > maxBytes) {
    throw new CapsuleSyncError("PAYLOAD_TOO_LARGE", "Remote object exceeded maximum byte limit.");
  }
  if (!response.body) {
    const ab = await response.arrayBuffer();
    if (ab.byteLength > maxBytes) {
      throw new CapsuleSyncError("PAYLOAD_TOO_LARGE", "Remote object exceeded maximum byte limit.");
    }
    return new Uint8Array(ab);
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new CapsuleSyncError("PAYLOAD_TOO_LARGE", "Remote object exceeded maximum byte limit.");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return new Uint8Array(Buffer.concat(chunks, total));
}

export class RetryableStorageError extends CapsuleSyncError {
  readonly retryAfterSec?: number;

  constructor(message: string, retryAfterSec?: number) {
    super("STORAGE_UNAVAILABLE", message, true);
    this.name = "RetryableStorageError";
    this.retryAfterSec = retryAfterSec;
  }
}

export function parseRetryAfterSec(headerValue: string | null): number | undefined {
  if (!headerValue) return undefined;
  const trimmed = headerValue.trim();
  if (/^\d+$/.test(trimmed)) {
    const secs = Number.parseInt(trimmed, 10);
    return Number.isFinite(secs) && secs > 0 ? secs : undefined;
  }
  const dateMs = Date.parse(trimmed);
  if (!Number.isNaN(dateMs)) {
    const deltaSec = Math.ceil((dateMs - Date.now()) / 1000);
    return deltaSec > 0 ? deltaSec : undefined;
  }
  return undefined;
}

function classifyHttpError(
  status: number,
  currentEtag?: string,
  retryAfterHeader?: string | null,
): CapsuleSyncError {
  if (status === 412 || status === 409) {
    return new ConflictError(`Conditional write rejected with HTTP ${status}.`, currentEtag);
  }
  if (status === 401 || status === 403) {
    return new CapsuleSyncError(
      "STORAGE_AUTH",
      `Storage rejected request with HTTP ${status} (check R2 credentials or clock skew).`,
      false,
    );
  }
  if (status === 413) {
    return new CapsuleSyncError("PAYLOAD_TOO_LARGE", "Storage rejected oversized object (HTTP 413).", false);
  }
  if (status === 408 || status === 429 || status >= 500) {
    const retryAfterSec =
      status === 429 || status === 503 ? parseRetryAfterSec(retryAfterHeader ?? null) : undefined;
    return new RetryableStorageError(`Transient storage failure (HTTP ${status}).`, retryAfterSec);
  }
  return new CapsuleSyncError("STORAGE_UNAVAILABLE", `Unexpected storage HTTP ${status}.`, false);
}

/**
 * Zero-dependency S3-compatible / Cloudflare R2 SnapshotStore using AWS SigV4 + native fetch().
 */
export class S3SnapshotStore extends BaseSnapshotStore {
  private readonly baseUrl: URL;
  private readonly bucket: string;
  private readonly region: string;
  private readonly prefix: string;
  private readonly getCredentials: () => Promise<SigV4Credentials>;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly maxResponseBytes: number;

  constructor(options: S3SnapshotStoreOptions) {
    super();
    const endpointIssue = validateEndpointUrl(options.endpoint, options.allowLoopbackHttp);
    if (endpointIssue) {
      throw new CapsuleSyncError("INVALID_INPUT", endpointIssue);
    }
    if (!options.bucket.trim() || /[/?#\\]/.test(options.bucket)) {
      throw new CapsuleSyncError("INVALID_INPUT", "Invalid S3/R2 bucket name.");
    }
    this.baseUrl = new URL(options.endpoint.replace(/\/+$/, ""));
    this.bucket = options.bucket.trim();
    this.region = (options.region ?? "auto").trim() || "auto";
    this.prefix = (options.prefix ?? "paseo-capsule-sync/v1").replace(/^\/+|\/+$/g, "");
    this.getCredentials = options.getCredentials;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.maxResponseBytes = options.maxResponseBytes ?? MAX_BLOB_BYTES + 65_536;
  }

  private fullKey(key: string): string {
    return this.prefix ? `${this.prefix}/${key}` : key;
  }

  private stripPrefix(fullKey: string): string | null {
    if (!this.prefix) return fullKey;
    const expected = `${this.prefix}/`;
    return fullKey.startsWith(expected) ? fullKey.slice(expected.length) : null;
  }

  private buildObjectUrl(key: string): URL {
    const encodedSegments = [this.bucket, ...this.fullKey(key).split("/")]
      .map((s) => encodeURIComponent(s))
      .join("/");
    return new URL(`${this.baseUrl.origin}/${encodedSegments}`);
  }

  private buildListUrl(prefix: string, cursor?: string): URL {
    const url = new URL(`${this.baseUrl.origin}/${encodeURIComponent(this.bucket)}`);
    url.searchParams.set("list-type", "2");
    url.searchParams.set("prefix", this.fullKey(prefix));
    if (cursor) {
      url.searchParams.set("continuation-token", cursor);
    }
    return url;
  }

  private async sendSigned(
    method: "GET" | "HEAD" | "PUT",
    url: URL,
    options: {
      headers?: Record<string, string>;
      body?: Uint8Array;
      signal?: AbortSignal;
    } = {},
  ): Promise<Response> {
    const credentials = await this.getCredentials();
    const signed = signAwsV4Request({
      method,
      url,
      region: this.region,
      service: "s3",
      headers: options.headers,
      body: options.body,
      credentials,
    });

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    const onExternalAbort = () => controller.abort();
    if (options.signal) {
      if (options.signal.aborted) controller.abort();
      else options.signal.addEventListener("abort", onExternalAbort, { once: true });
    }

    try {
      const response = await this.fetchImpl(url.toString(), {
        method,
        headers: signed.headers,
        body: options.body ? Buffer.from(options.body) : undefined,
        redirect: "manual",
        signal: controller.signal,
      });

      // Never follow redirects (would risk leaking Authorization header to another host).
      if (response.status >= 300 && response.status < 400) {
        throw new CapsuleSyncError(
          "STORAGE_UNAVAILABLE",
          "Storage endpoint returned an unexpected redirect.",
          false,
        );
      }
      return response;
    } catch (err) {
      if (err instanceof CapsuleSyncError) throw err;
      throw new CapsuleSyncError(
        "STORAGE_UNAVAILABLE",
        "Network request to object storage failed or timed out.",
        true,
      );
    } finally {
      clearTimeout(timer);
      if (options.signal) {
        options.signal.removeEventListener("abort", onExternalAbort);
      }
    }
  }

  async head(key: string, signal?: AbortSignal): Promise<ObjectInfo | null> {
    assertValidStorageKey(key);
    const res = await this.sendSigned("HEAD", this.buildObjectUrl(key), { signal });
    if (res.status === 404) return null;
    if (!res.ok) throw classifyHttpError(res.status, undefined, res.headers.get("retry-after"));
    const etag = res.headers.get("etag") ?? "";
    const bytes = Number(res.headers.get("content-length") ?? "0");
    return { etag, bytes };
  }

  async get(key: string, signal?: AbortSignal): Promise<StoredObject | null> {
    assertValidStorageKey(key);
    const res = await this.sendSigned("GET", this.buildObjectUrl(key), { signal });
    if (res.status === 404) return null;
    if (!res.ok) throw classifyHttpError(res.status, undefined, res.headers.get("retry-after"));
    const body = await readBoundedBody(res, this.maxResponseBytes);
    const etag = res.headers.get("etag") ?? "";
    return { body, etag };
  }

  async put(
    key: string,
    body: Uint8Array,
    condition: WriteCondition,
    signal?: AbortSignal,
  ): Promise<ObjectInfo> {
    assertValidStorageKey(key);
    if (body.byteLength > MAX_BLOB_BYTES) {
      throw new CapsuleSyncError("PAYLOAD_TOO_LARGE", "Object exceeds maximum blob byte limit.");
    }
    const headers: Record<string, string> = {
      "content-type": key.endsWith(".json") ? "application/json" : "application/octet-stream",
    };
    if (condition.type === "create") {
      headers["if-none-match"] = "*";
    } else {
      headers["if-match"] = condition.etag;
    }

    const res = await this.sendSigned("PUT", this.buildObjectUrl(key), {
      headers,
      body,
      signal,
    });
    if (!res.ok) {
      throw classifyHttpError(
        res.status,
        res.headers.get("etag") ?? undefined,
        res.headers.get("retry-after"),
      );
    }
    const etag = res.headers.get("etag") ?? `"${""}"`;
    return { etag, bytes: body.byteLength };
  }

  async list(prefix: string, cursor?: string, signal?: AbortSignal): Promise<ListPage> {
    assertValidListPrefix(prefix);
    const res = await this.sendSigned("GET", this.buildListUrl(prefix, cursor), { signal });
    if (!res.ok) throw classifyHttpError(res.status, undefined, res.headers.get("retry-after"));
    const bytes = await readBoundedBody(res, MAX_LIST_XML_BYTES);
    const xml = Buffer.from(bytes).toString("utf8");
    const parsed = parseListObjectsV2Xml(xml);
    const keys: string[] = [];
    for (const full of parsed.keys) {
      const stripped = this.stripPrefix(full);
      if (stripped !== null) keys.push(stripped);
    }
    return {
      keys,
      cursor: parsed.nextContinuationToken,
    };
  }
}
