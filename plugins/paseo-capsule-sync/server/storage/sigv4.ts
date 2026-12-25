import { createHash, createHmac } from "node:crypto";

export interface SigV4Credentials {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
}

export interface SigV4SignInput {
  method: "GET" | "HEAD" | "PUT" | "POST" | "DELETE";
  url: URL;
  region: string;
  service?: string;
  headers?: Record<string, string>;
  body?: Uint8Array;
  credentials: SigV4Credentials;
  now?: Date;
}

export interface SigV4SignedResult {
  headers: Record<string, string>;
  canonicalRequest: string;
  stringToSign: string;
  authorization: string;
  amzDate: string;
  payloadHash: string;
}

/**
 * RFC 3986 URI percent-encoding for AWS SigV4: unreserved chars are [A-Za-z0-9-_.~],
 * all other UTF-8 bytes are encoded as uppercase %XX. When `encodeSlash` is false,
 * `/` path separators are preserved.
 */
export function awsUriEncode(value: string, encodeSlash = true): string {
  const bytes = Buffer.from(value, "utf8");
  let out = "";
  for (let i = 0; i < bytes.length; i += 1) {
    const b = bytes[i];
    const isUnreserved =
      (b >= 0x41 && b <= 0x5a) || // A-Z
      (b >= 0x61 && b <= 0x7a) || // a-z
      (b >= 0x30 && b <= 0x39) || // 0-9
      b === 0x2d || // -
      b === 0x5f || // _
      b === 0x2e || // .
      b === 0x7e; // ~
    if (isUnreserved || (!encodeSlash && b === 0x2f)) {
      out += String.fromCharCode(b);
    } else {
      out += "%" + b.toString(16).toUpperCase().padStart(2, "0");
    }
  }
  return out;
}

function sha256HexBytes(data: Uint8Array | string): string {
  return createHash("sha256").update(data).digest("hex");
}

function hmacBuf(key: Buffer | string, data: string): Buffer {
  return createHmac("sha256", key).update(data, "utf8").digest();
}

export function formatAmzDate(date: Date): { amzDate: string; dateStamp: string } {
  const iso = date.toISOString(); // YYYY-MM-DDTHH:mm:ss.sssZ
  const dateStamp = iso.slice(0, 10).replace(/-/g, "");
  const timePart = iso.slice(11, 19).replace(/:/g, "");
  return {
    amzDate: `${dateStamp}T${timePart}Z`,
    dateStamp,
  };
}

function canonicalizeUri(pathname: string): string {
  if (!pathname || pathname === "/") return "/";
  // Decode any existing percent-encoding in URL.pathname then re-encode per AWS SigV4 rules.
  const segments = pathname.split("/").map((seg) => {
    try {
      return awsUriEncode(decodeURIComponent(seg), true);
    } catch {
      return awsUriEncode(seg, true);
    }
  });
  return segments.join("/");
}

function canonicalizeQuery(searchParams: URLSearchParams): string {
  const pairs: [string, string][] = [];
  searchParams.forEach((value, key) => {
    pairs.push([awsUriEncode(key, true), awsUriEncode(value, true)]);
  });
  pairs.sort((a, b) => {
    if (a[0] < b[0]) return -1;
    if (a[0] > b[0]) return 1;
    if (a[1] < b[1]) return -1;
    if (a[1] > b[1]) return 1;
    return 0;
  });
  return pairs.map(([k, v]) => `${k}=${v}`).join("&");
}

function normalizeHeaderValue(value: string): string {
  return value.trim().replace(/\s+/g, " ");
}

/**
 * Signs an S3/R2 HTTP request with AWS Signature Version 4 using Node's `node:crypto`.
 */
export function signAwsV4Request(input: SigV4SignInput): SigV4SignedResult {
  const service = input.service ?? "s3";
  const now = input.now ?? new Date();
  const { amzDate, dateStamp } = formatAmzDate(now);
  const body = input.body ?? new Uint8Array(0);
  const payloadHash = sha256HexBytes(body);

  const normalizedHeaders = new Map<string, string>();
  if (input.headers) {
    for (const [key, value] of Object.entries(input.headers)) {
      normalizedHeaders.set(key.toLowerCase(), normalizeHeaderValue(value));
    }
  }
  normalizedHeaders.set("host", input.url.host);
  normalizedHeaders.set("x-amz-date", amzDate);
  normalizedHeaders.set("x-amz-content-sha256", payloadHash);
  if (input.credentials.sessionToken) {
    normalizedHeaders.set("x-amz-security-token", normalizeHeaderValue(input.credentials.sessionToken));
  }

  const sortedHeaderNames = [...normalizedHeaders.keys()].sort();
  const canonicalHeaders =
    sortedHeaderNames.map((name) => `${name}:${normalizedHeaders.get(name)!}`).join("\n") + "\n";
  const signedHeaders = sortedHeaderNames.join(";");

  const canonicalUri = canonicalizeUri(input.url.pathname);
  const canonicalQuery = canonicalizeQuery(input.url.searchParams);

  const canonicalRequest = [
    input.method,
    canonicalUri,
    canonicalQuery,
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join("\n");

  const credentialScope = `${dateStamp}/${input.region}/${service}/aws4_request`;
  const stringToSign = [
    "AWS4-HMAC-SHA256",
    amzDate,
    credentialScope,
    sha256HexBytes(canonicalRequest),
  ].join("\n");

  const kDate = hmacBuf(`AWS4${input.credentials.secretAccessKey}`, dateStamp);
  const kRegion = hmacBuf(kDate, input.region);
  const kService = hmacBuf(kRegion, service);
  const kSigning = hmacBuf(kService, "aws4_request");
  const signature = createHmac("sha256", kSigning).update(stringToSign, "utf8").digest("hex");

  const authorization = `AWS4-HMAC-SHA256 Credential=${input.credentials.accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;

  const outHeaders: Record<string, string> = {};
  for (const name of sortedHeaderNames) {
    outHeaders[name] = normalizedHeaders.get(name)!;
  }
  outHeaders.authorization = authorization;

  return {
    headers: outHeaders,
    canonicalRequest,
    stringToSign,
    authorization,
    amzDate,
    payloadHash,
  };
}
