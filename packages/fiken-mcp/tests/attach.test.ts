import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it } from "vitest";
import { apiKeyAuth, FikenClient } from "../src/client.js";
import type { HttpGet } from "../src/receipt-source.js";
import { createServer, type ServerOptions } from "../src/server.js";

const PDF = Buffer.from("%PDF-1.7\nsynthetic receipt\n%%EOF");
type Recorded = { method: string; url: string; body?: unknown };

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function vendor(handler: (req: Recorded) => Response) {
  const requests: Recorded[] = [];
  const fiken = new FikenClient({
    auth: apiKeyAuth("synthetic"),
    fetch: async (input, init) => {
      const req = { method: init?.method ?? "GET", url: String(input), body: init?.body };
      requests.push(req);
      return handler(req);
    },
  });
  return { fiken, requests };
}

async function connect(fiken: FikenClient, options: ServerOptions = {}) {
  const mcp = createServer(fiken, options);
  const client = new Client({ name: "test", version: "0.0.0" });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await Promise.all([mcp.connect(st), client.connect(ct)]);
  return { client, close: async () => { await client.close(); await mcp.close(); } };
}

function textOf(result: Awaited<ReturnType<Client["callTool"]>>): string {
  return (result.content as Array<{ text?: string }>).map((c) => c.text ?? "").join("");
}

const created = () => new Response(null, { status: 201, headers: { location: "https://api.fiken.no/api/v2/companies/acme/purchases/7/attachments/1" } });

describe("fiken_attach_to_purchase sources", () => {
  it("previews base64 without echoing content or calling Fiken", async () => {
    const { fiken, requests } = vendor(() => jsonResponse({}));
    const { client, close } = await connect(fiken, { allowLocalFiles: false });
    try {
      const contentBase64 = PDF.toString("base64");
      const result = await client.callTool({ name: "fiken_attach_to_purchase", arguments: { companySlug: "acme", purchaseId: 7, contentBase64 } });
      expect(textOf(result)).toContain(`[${PDF.byteLength} bytes]`);
      expect(textOf(result)).not.toContain(contentBase64);
      expect(requests).toHaveLength(0);
    } finally { await close(); }
  });

  it("attaches base64 content in remote mode as multipart with the sniffed type", async () => {
    const { fiken, requests } = vendor((req) => (req.method === "POST" ? created() : jsonResponse({ purchaseId: 7, attachments: [] })));
    const { client, close } = await connect(fiken, { allowLocalFiles: false });
    try {
      const result = await client.callTool({ name: "fiken_attach_to_purchase", arguments: { companySlug: "acme", purchaseId: 7, contentBase64: PDF.toString("base64"), filename: "Kvittering øl", confirm: true } });
      expect(result.isError).toBeFalsy();
      const data = JSON.parse(textOf(result));
      expect(data).toMatchObject({ uploaded: true, filename: "Kvittering øl.pdf", contentType: "application/pdf", duplicateCheck: "done" });
      const post = requests.find((r) => r.method === "POST")!;
      expect(post.url).toBe("https://api.fiken.no/api/v2/companies/acme/purchases/7/attachments");
      const form = post.body as FormData;
      expect(form.get("filename")).toBe("Kvittering øl.pdf");
      const file = form.get("file") as Blob;
      expect(file.type).toBe("application/pdf");
      expect(Buffer.from(await file.arrayBuffer()).equals(PDF)).toBe(true);
    } finally { await close(); }
  });

  it("downloads URL receipts server-side and hides the query string", async () => {
    const { fiken } = vendor((req) => (req.method === "POST" ? created() : jsonResponse({ attachments: [] })));
    const urls: string[] = [];
    const get: HttpGet = async (url) => { urls.push(url.toString()); return { status: 200, headers: {}, bytes: new Uint8Array(PDF) }; };
    const { client, close } = await connect(fiken, { allowLocalFiles: false, urlFetch: { get } });
    try {
      const url = "https://files.example.com/invoice-123.pdf?sig=SECRET";
      const result = await client.callTool({ name: "fiken_attach_to_purchase", arguments: { companySlug: "acme", purchaseId: 7, url, confirm: true } });
      expect(result.isError).toBeFalsy();
      expect(textOf(result)).toContain("invoice-123.pdf");
      expect(textOf(result)).not.toContain("SECRET");
      expect(urls).toEqual([url]);
    } finally { await close(); }
  });

  it("skips a same-named attachment unless allowDuplicate is set", async () => {
    const { fiken, requests } = vendor((req) => (req.method === "POST" ? created() : jsonResponse({ attachments: [{ identifier: "faktura.pdf", downloadUrl: "https://x" }] })));
    const { client, close } = await connect(fiken, { allowLocalFiles: false });
    try {
      const args = { companySlug: "acme", purchaseId: 7, contentBase64: PDF.toString("base64"), filename: "Faktura.pdf", confirm: true };
      const skipped = await client.callTool({ name: "fiken_attach_to_purchase", arguments: args });
      expect(JSON.parse(textOf(skipped))).toMatchObject({ uploaded: false });
      expect(requests.filter((r) => r.method === "POST")).toHaveLength(0);
      const forced = await client.callTool({ name: "fiken_attach_to_purchase", arguments: { ...args, allowDuplicate: true } });
      expect(JSON.parse(textOf(forced))).toMatchObject({ uploaded: true, duplicateCheck: "skipped" });
      expect(requests.filter((r) => r.method === "POST")).toHaveLength(1);
    } finally { await close(); }
  });

  it("still attaches when the duplicate lookup fails, and says so", async () => {
    const { fiken } = vendor((req) => (req.method === "POST" ? created() : new Response("down", { status: 503 })));
    const { client, close } = await connect(fiken, { allowLocalFiles: false });
    try {
      const result = await client.callTool({ name: "fiken_attach_to_purchase", arguments: { companySlug: "acme", purchaseId: 7, contentBase64: PDF.toString("base64"), confirm: true } });
      expect(JSON.parse(textOf(result))).toMatchObject({ uploaded: true, duplicateCheck: "unavailable" });
    } finally { await close(); }
  });

  it("requires exactly one source and honours the URL allowlist", async () => {
    const { fiken, requests } = vendor(() => jsonResponse({}));
    const { client, close } = await connect(fiken, { urlFetch: { allowedHosts: [".sharepoint.com"] } });
    try {
      const none = await client.callTool({ name: "fiken_attach_to_purchase", arguments: { companySlug: "acme", purchaseId: 7, confirm: true } });
      expect(none.isError).toBe(true);
      const blocked = await client.callTool({ name: "fiken_attach_to_purchase", arguments: { companySlug: "acme", purchaseId: 7, url: "https://files.example.com/a.pdf" } });
      expect(textOf(blocked)).toContain("FIKEN_UPLOAD_URL_ALLOWED_HOSTS");
      expect(requests).toHaveLength(0);
    } finally { await close(); }
  });
});
