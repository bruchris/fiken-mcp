import { describe, expect, it } from "vitest";
import {
  checkReceiptUrl,
  httpsGet,
  isNonPublicAddress,
  publicOnlyLookup,
  receiptFilename,
  receiptFromBase64,
  receiptFromUrl,
  redactUrl,
  sniffReceiptType,
  type HttpGet,
} from "../src/receipt-source.js";

const PDF = new Uint8Array(Buffer.from("%PDF-1.7\nsynthetic\n%%EOF"));
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0]);
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0]);

function fakeGet(routes: Record<string, { status: number; headers?: Record<string, string>; bytes?: Uint8Array }>): HttpGet & { calls: string[] } {
  const calls: string[] = [];
  const get = (async (url: URL) => {
    calls.push(url.toString());
    const route = routes[url.toString()];
    if (!route) throw new Error(`unexpected ${url.toString()}`);
    return { status: route.status, headers: route.headers ?? {}, bytes: route.bytes ?? new Uint8Array() };
  }) as HttpGet & { calls: string[] };
  get.calls = calls;
  return get;
}

describe("receipt sniffing and names", () => {
  it("identifies PDF, PNG and JPEG by content", () => {
    expect(sniffReceiptType(PDF)).toBe("application/pdf");
    expect(sniffReceiptType(PNG)).toBe("image/png");
    expect(sniffReceiptType(JPEG)).toBe("image/jpeg");
    expect(sniffReceiptType(new Uint8Array(Buffer.from("<html>")))).toBeUndefined();
  });

  it("keeps plain names and fixes extensions to match the content", () => {
    expect(receiptFilename("Kvittering båt.pdf", "application/pdf")).toBe("Kvittering båt.pdf");
    expect(receiptFilename("../../etc/invoice", "application/pdf")).toBe("invoice.pdf");
    expect(receiptFilename("scan.pdf", "image/jpeg")).toBe("scan.jpg");
    expect(receiptFilename("photo.JPEG", "image/jpeg")).toBe("photo.JPEG");
    expect(receiptFilename(undefined, "image/png")).toBe("receipt.png");
  });

  it("identifies GIF for Fiken", () => {
    expect(sniffReceiptType(new Uint8Array(Buffer.from("GIF89a....")))).toBe("image/gif");
    expect(receiptFilename("scan", "image/gif")).toBe("scan.gif");
  });
});

describe("base64 receipts", () => {
  it("decodes plain base64 and data URLs", () => {
    const plain = receiptFromBase64(Buffer.from(PDF).toString("base64"), "faktura");
    expect(plain.contentType).toBe("application/pdf");
    expect(plain.filename).toBe("faktura.pdf");
    expect(plain.bytes).toEqual(PDF);
    const dataUrl = receiptFromBase64(`data:image/png;base64,${Buffer.from(PNG).toString("base64")}`);
    expect(dataUrl.contentType).toBe("image/png");
  });

  it("rejects invalid, empty, oversized and non-receipt content", () => {
    expect(() => receiptFromBase64("not base64!!")).toThrow(/not valid base64/);
    expect(() => receiptFromBase64(Buffer.from("<html></html>").toString("base64"))).toThrow(/not a PDF, PNG, JPEG or GIF/);
    const big = Buffer.concat([Buffer.from("%PDF-"), Buffer.alloc(2048)]).toString("base64");
    expect(() => receiptFromBase64(big, "x.pdf", 1024)).toThrow(/larger than/);
  });
});

describe("receipt URL policy", () => {
  it("classifies non-public addresses", () => {
    for (const address of ["10.0.0.1", "127.0.0.1", "169.254.169.254", "172.20.1.1", "192.168.1.10", "100.64.0.1", "0.0.0.0", "::1", "fd00::1", "fe80::1", "::ffff:10.0.0.1", "::ffff:7f00:1"]) {
      expect(isNonPublicAddress(address), address).toBe(true);
    }
    for (const address of ["8.8.8.8", "13.107.136.10", "2606:4700::1111", "::ffff:8.8.8.8"]) {
      expect(isNonPublicAddress(address), address).toBe(false);
    }
  });

  it("accepts only public https URLs without credentials", () => {
    expect(checkReceiptUrl("https://contoso.sharepoint.com/file.pdf").hostname).toBe("contoso.sharepoint.com");
    expect(() => checkReceiptUrl("http://example.com/a.pdf")).toThrow(/https/);
    expect(() => checkReceiptUrl("https://user:pw@example.com/a.pdf")).toThrow(/credentials/);
    expect(() => checkReceiptUrl("https://localhost/a.pdf")).toThrow(/public host/);
    expect(() => checkReceiptUrl("https://127.0.0.1/a.pdf")).toThrow(/public host/);
    expect(() => checkReceiptUrl("https://[::1]/a.pdf")).toThrow(/public host/);
    expect(() => checkReceiptUrl("https://metadata.internal/a.pdf")).toThrow(/public host/);
  });

  it("applies the host allowlist, including subdomain rules", () => {
    const policy = { allowedHosts: [".sharepoint.com", "vercel.com"] };
    expect(() => checkReceiptUrl("https://fjordbyte.sharepoint.com/x.pdf", policy)).not.toThrow();
    expect(() => checkReceiptUrl("https://vercel.com/invoice.pdf", policy)).not.toThrow();
    expect(() => checkReceiptUrl("https://api.vercel.com/invoice.pdf", policy)).toThrow(/ALLOWED_HOSTS/);
    expect(() => checkReceiptUrl("https://evil-sharepoint.com/x.pdf", policy)).toThrow(/ALLOWED_HOSTS/);
  });

  it("redacts query strings that may hold pre-signed tokens", () => {
    expect(redactUrl("https://x.sharepoint.com/download.aspx?tempauth=secret")).toBe("https://x.sharepoint.com/download.aspx");
  });
});

describe("receipt URL download", () => {
  it("downloads, names from Content-Disposition and sniffs the type", async () => {
    const get = fakeGet({
      "https://files.example.com/dl?token=t": { status: 200, headers: { "content-disposition": "attachment; filename*=UTF-8''Faktura%20%C3%B8l.pdf" }, bytes: PDF },
    });
    const file = await receiptFromUrl("https://files.example.com/dl?token=t", undefined, { get });
    expect(file).toMatchObject({ filename: "Faktura øl.pdf", contentType: "application/pdf" });
  });

  it("re-validates every redirect hop", async () => {
    const toPrivate = fakeGet({ "https://files.example.com/a": { status: 302, headers: { location: "https://10.1.2.3/secret" } } });
    await expect(receiptFromUrl("https://files.example.com/a", undefined, { get: toPrivate })).rejects.toThrow(/public host/);
    const toHttp = fakeGet({ "https://files.example.com/a": { status: 301, headers: { location: "http://files.example.com/b" } } });
    await expect(receiptFromUrl("https://files.example.com/a", undefined, { get: toHttp })).rejects.toThrow(/https/);
    const ok = fakeGet({
      "https://files.example.com/a": { status: 302, headers: { location: "/b.png" } },
      "https://files.example.com/b.png": { status: 200, bytes: PNG },
    });
    const file = await receiptFromUrl("https://files.example.com/a", undefined, { get: ok });
    expect(file).toMatchObject({ filename: "b.png", contentType: "image/png" });
    expect(ok.calls).toHaveLength(2);
  });

  it("explains expired links and refuses non-receipt bodies", async () => {
    const expired = fakeGet({ "https://files.example.com/a": { status: 403 } });
    await expect(receiptFromUrl("https://files.example.com/a", undefined, { get: expired })).rejects.toThrow(/HTTP 403.*fresh/);
    const html = fakeGet({ "https://files.example.com/a": { status: 200, bytes: new Uint8Array(Buffer.from("<html>login</html>")) } });
    await expect(receiptFromUrl("https://files.example.com/a", undefined, { get: html })).rejects.toThrow(/not a PDF/);
  });

  it("stops redirect loops", async () => {
    const loop = fakeGet({ "https://files.example.com/a": { status: 302, headers: { location: "https://files.example.com/a" } } });
    await expect(receiptFromUrl("https://files.example.com/a", undefined, { get: loop })).rejects.toThrow(/too many/);
  });

  it("refuses at connect time when a public name resolves to a private address", async () => {
    const rebinding = publicOnlyLookup((_host, callback) => callback(null, [{ address: "127.0.0.1", family: 4 }]));
    const get = httpsGet(rebinding);
    await expect(get(new URL("https://receipts.example.com/a.pdf"), { timeoutMs: 2000, maxBytes: 1024 })).rejects.toThrow(/public host/);
  });

  it("resolves public addresses through the guarded lookup", async () => {
    const lookup = publicOnlyLookup((_host, callback) => callback(null, [{ address: "93.184.215.14", family: 4 }]));
    const address = await new Promise<string>((resolve, reject) =>
      lookup("example.com", {}, (error, value) => (error ? reject(error) : resolve(String(value)))),
    );
    expect(address).toBe("93.184.215.14");
  });
});
