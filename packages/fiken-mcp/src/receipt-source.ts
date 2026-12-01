import { lookup as dnsLookup } from "node:dns";
import { request as httpsRequest } from "node:https";
import type { IncomingHttpHeaders } from "node:http";
import { BlockList, isIP, type LookupFunction } from "node:net";
import { basename, extname } from "node:path";

/** Receipts larger than this are refused before upload. */
export const MAX_RECEIPT_BYTES = 15 * 1024 * 1024;
const MAX_REDIRECTS = 5;
const DEFAULT_TIMEOUT_MS = 20_000;

export type ReceiptMimeType = "application/pdf" | "image/png" | "image/jpeg" | "image/gif";

export type ReceiptFile = {
  bytes: Uint8Array;
  filename: string;
  contentType: ReceiptMimeType;
};

const EXTENSION_BY_TYPE: Record<ReceiptMimeType, string> = {
  "application/pdf": ".pdf",
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/gif": ".gif",
};

export class ReceiptSourceError extends Error {}

/** Identify a receipt by its leading bytes rather than trusting names or headers. */
export function sniffReceiptType(bytes: Uint8Array): ReceiptMimeType | undefined {
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a) {
    return "image/png";
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
  if (bytes.length >= 6) {
    const sig = Buffer.from(bytes.subarray(0, 6)).toString("latin1");
    if (sig === "GIF87a" || sig === "GIF89a") return "image/gif";
  }
  // PDF readers accept a short preamble before the header.
  const head = Buffer.from(bytes.subarray(0, 1024)).toString("latin1");
  if (head.includes("%PDF-")) return "application/pdf";
  return undefined;
}

/** Keep a plain file name and make its extension agree with the sniffed type. */
export function receiptFilename(candidate: string | undefined, type: ReceiptMimeType): string {
  const raw = basename((candidate ?? "").replace(/\\/g, "/")).replace(/[\u0000-\u001f"<>|*?:]/g, "").trim();
  const wanted = EXTENSION_BY_TYPE[type];
  const rawExt = extname(raw);
  const ext = rawExt.toLowerCase();
  const stem = (rawExt ? raw.slice(0, -rawExt.length) : raw).slice(0, 120) || "receipt";
  const sameType = ext === wanted || (type === "image/jpeg" && ext === ".jpeg");
  return sameType ? `${stem}${rawExt}` : `${stem}${wanted}`;
}

function checkedReceipt(bytes: Uint8Array, filename: string | undefined, maxBytes: number): ReceiptFile {
  if (bytes.byteLength === 0) throw new ReceiptSourceError("The receipt is empty.");
  if (bytes.byteLength > maxBytes) throw new ReceiptSourceError(`The receipt is larger than ${Math.floor(maxBytes / 1024 / 1024)} MB.`);
  const contentType = sniffReceiptType(bytes);
  if (!contentType) throw new ReceiptSourceError("The receipt is not a PDF, PNG, JPEG or GIF file.");
  return { bytes, filename: receiptFilename(filename, contentType), contentType };
}

/** Decode a base64 (or data: URL) receipt sent by the model, e.g. an Outlook attachment. */
export function receiptFromBase64(contentBase64: string, filename?: string, maxBytes = MAX_RECEIPT_BYTES): ReceiptFile {
  const payload = contentBase64.trim().replace(/^data:[^;,]*(;[^,]*)?,/i, "").replace(/\s+/g, "");
  if (!payload || !/^[A-Za-z0-9+/_-]+={0,2}$/.test(payload)) {
    throw new ReceiptSourceError("contentBase64 is not valid base64.");
  }
  if (Math.floor((payload.length * 3) / 4) > maxBytes + 3) {
    throw new ReceiptSourceError(`The receipt is larger than ${Math.floor(maxBytes / 1024 / 1024)} MB.`);
  }
  return checkedReceipt(new Uint8Array(Buffer.from(payload, "base64")), filename, maxBytes);
}

const blocked = new BlockList();
for (const [network, prefix] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16],
  ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15],
  ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4],
] as const) blocked.addSubnet(network, prefix, "ipv4");
for (const [network, prefix] of [
  ["::", 128], ["::1", 128], ["fc00::", 7], ["fe80::", 10], ["ff00::", 8], ["2001:db8::", 32], ["64:ff9b::", 96], ["100::", 64],
] as const) blocked.addSubnet(network, prefix, "ipv6");

/** True for loopback, private, link-local, CGNAT, documentation, multicast and reserved addresses. */
export function isNonPublicAddress(address: string): boolean {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
  if (mapped?.[1]) return isNonPublicAddress(mapped[1]);
  const family = isIP(address);
  if (family === 4) return blocked.check(address, "ipv4");
  if (family === 6) return blocked.check(address, "ipv6") || /^::ffff:/i.test(address);
  return true;
}

export type HostPolicy = { allowedHosts?: string[] };

function hostAllowed(hostname: string, allowedHosts: string[] | undefined): boolean {
  if (!allowedHosts?.length) return true;
  const host = hostname.toLowerCase();
  return allowedHosts.some((entry) => {
    const rule = entry.trim().toLowerCase();
    if (!rule) return false;
    return rule.startsWith(".") ? host.endsWith(rule) || host === rule.slice(1) : host === rule;
  });
}

/** Validate a receipt URL without fetching it. Returns the parsed URL. */
export function checkReceiptUrl(raw: string, policy: HostPolicy = {}): URL {
  let url: URL;
  try { url = new URL(raw); } catch { throw new ReceiptSourceError("url is not a valid URL."); }
  if (url.protocol !== "https:") throw new ReceiptSourceError("Only https:// receipt URLs are allowed.");
  if (url.username || url.password) throw new ReceiptSourceError("Receipt URLs must not contain credentials.");
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (isIP(host) && isNonPublicAddress(host)) throw new ReceiptSourceError("Receipt URLs must point to a public host.");
  if (/^(localhost|.*\.localhost|.*\.local|.*\.internal)$/i.test(host)) throw new ReceiptSourceError("Receipt URLs must point to a public host.");
  if (!hostAllowed(host, policy.allowedHosts)) throw new ReceiptSourceError(`Host ${host} is not in FIKEN_UPLOAD_URL_ALLOWED_HOSTS.`);
  return url;
}

/** Describe a URL without its query string, which often carries a pre-signed token. */
export function redactUrl(url: string): string {
  try { const parsed = new URL(url); return `${parsed.origin}${parsed.pathname}`; } catch { return "[invalid url]"; }
}

type Resolver = (hostname: string, callback: (error: NodeJS.ErrnoException | null, addresses: Array<{ address: string; family: number }>) => void) => void;

const systemResolver: Resolver = (hostname, callback) => dnsLookup(hostname, { all: true, verbatim: true }, callback);

/** A socket lookup that refuses to connect to non-public addresses (checked at connect time, so DNS rebinding cannot slip past). */
export function publicOnlyLookup(resolve: Resolver = systemResolver): LookupFunction {
  return (hostname, options, callback) => {
    resolve(hostname, (error, addresses) => {
      if (error) return callback(error, "", 4);
      const usable = addresses.filter((entry) => !options.family || entry.family === options.family);
      if (!usable.length || usable.some((entry) => isNonPublicAddress(entry.address))) {
        const refused = Object.assign(new Error("Receipt host resolves to a non-public address."), { code: "ERECEIPTHOST" });
        return callback(refused, "", 4);
      }
      if ((options as { all?: boolean }).all) {
        return (callback as unknown as (e: null, a: typeof usable) => void)(null, usable);
      }
      const first = usable[0]!;
      return callback(null, first.address, first.family);
    });
  };
}

export type HttpGetResult = { status: number; headers: IncomingHttpHeaders; bytes: Uint8Array };
export type HttpGet = (url: URL, options: { timeoutMs: number; maxBytes: number }) => Promise<HttpGetResult>;

/** GET over HTTPS with a public-only resolver, a timeout and a body cap. Redirects are returned, not followed. */
export function httpsGet(lookup: LookupFunction = publicOnlyLookup()): HttpGet {
  return (url, { timeoutMs, maxBytes }) => new Promise((resolve, reject) => {
    const req = httpsRequest(url, { method: "GET", lookup, headers: { accept: "application/pdf,image/png,image/jpeg,image/gif,*/*;q=0.5", "user-agent": "fiken-mcp receipt fetch" } }, (res) => {
      const status = res.statusCode ?? 0;
      if (status >= 300 && status < 400) { res.resume(); return resolve({ status, headers: res.headers, bytes: new Uint8Array() }); }
      const declared = Number(res.headers["content-length"] ?? 0);
      if (declared > maxBytes) { res.destroy(); return reject(new ReceiptSourceError(`The receipt is larger than ${Math.floor(maxBytes / 1024 / 1024)} MB.`)); }
      const chunks: Buffer[] = [];
      let size = 0;
      res.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > maxBytes) { res.destroy(); reject(new ReceiptSourceError(`The receipt is larger than ${Math.floor(maxBytes / 1024 / 1024)} MB.`)); return; }
        chunks.push(chunk);
      });
      res.on("end", () => resolve({ status, headers: res.headers, bytes: new Uint8Array(Buffer.concat(chunks)) }));
      res.on("error", () => reject(new ReceiptSourceError("The receipt download was interrupted.")));
    });
    req.setTimeout(timeoutMs, () => req.destroy(new ReceiptSourceError("The receipt download timed out.")));
    req.on("error", (error: Error & { code?: string }) => {
      if (error instanceof ReceiptSourceError) return reject(error);
      if (error.code === "ERECEIPTHOST") return reject(new ReceiptSourceError("Receipt URLs must point to a public host."));
      reject(new ReceiptSourceError("The receipt could not be downloaded."));
    });
    req.end();
  });
}

function filenameFromHeaders(headers: IncomingHttpHeaders): string | undefined {
  const disposition = headers["content-disposition"];
  if (!disposition) return undefined;
  const star = /filename\*\s*=\s*[^']*'[^']*'([^;]+)/i.exec(disposition);
  if (star?.[1]) { try { return decodeURIComponent(star[1].trim()); } catch { /* fall through */ } }
  const plain = /filename\s*=\s*"?([^";]+)"?/i.exec(disposition);
  return plain?.[1]?.trim();
}

function filenameFromUrl(url: URL): string | undefined {
  const last = url.pathname.split("/").filter(Boolean).pop();
  if (!last) return undefined;
  try { return decodeURIComponent(last); } catch { return last; }
}

export type UrlFetchOptions = HostPolicy & {
  get?: HttpGet;
  maxBytes?: number;
  timeoutMs?: number;
};

/**
 * Download a receipt from a public HTTPS URL, such as a SharePoint/OneDrive pre-signed
 * download URL or a vendor's invoice PDF link. Every redirect hop is re-validated.
 */
export async function receiptFromUrl(raw: string, filename: string | undefined, options: UrlFetchOptions = {}): Promise<ReceiptFile> {
  const get = options.get ?? httpsGet();
  const maxBytes = options.maxBytes ?? MAX_RECEIPT_BYTES;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  let url = checkReceiptUrl(raw, options);
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    const response = await get(url, { timeoutMs, maxBytes });
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.location;
      if (!location) throw new ReceiptSourceError("The receipt URL redirected without a location.");
      url = checkReceiptUrl(new URL(location, url).toString(), options);
      continue;
    }
    if (response.status !== 200) {
      throw new ReceiptSourceError(`The receipt URL answered HTTP ${response.status}. Pre-signed links expire; fetch a fresh one.`);
    }
    return checkedReceipt(response.bytes, filename ?? filenameFromHeaders(response.headers) ?? filenameFromUrl(url), maxBytes);
  }
  throw new ReceiptSourceError("The receipt URL redirected too many times.");
}

export function allowedHostsFromEnv(env: NodeJS.ProcessEnv = process.env): string[] | undefined {
  const hosts = env.FIKEN_UPLOAD_URL_ALLOWED_HOSTS?.split(",").map((host) => host.trim()).filter(Boolean);
  return hosts?.length ? hosts : undefined;
}

export function urlFetchDisabledByEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  return /^(0|false|off|no)$/i.test(env.FIKEN_UPLOAD_URL_FETCH?.trim() ?? "");
}
