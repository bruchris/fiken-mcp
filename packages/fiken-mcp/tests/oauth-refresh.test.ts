import { describe, expect, it, vi } from "vitest";
import { keyVaultTarget } from "../src/auth.js";
import { apiKeyAuth, companySlugOfUrl, FikenClient } from "../src/client.js";
import { companySlugsFromEnv, keyVaultOAuthClientFromEnv } from "../src/env.js";
import { refreshingOAuthAuth } from "../src/oauth-refresh.js";
import { checkVaultUrl, KeyVaultSecretStore, managedIdentityTokenSource, type RefreshTokenStore } from "../src/token-store.js";

function memoryStore(initial?: string): RefreshTokenStore & { value?: string; sets: number; failNext: number } {
  const store = {
    value: initial,
    sets: 0,
    failNext: 0,
    async get() { return store.value; },
    async set(value: string) {
      if (store.failNext > 0) { store.failNext -= 1; throw new Error("vault down"); }
      store.sets += 1;
      store.value = value;
    },
  };
  return store;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

describe("refreshingOAuthAuth", () => {
  it("refreshes once, saves the rotated refresh token and reuses the access token until near expiry", async () => {
    let clock = 1_000_000;
    const store = memoryStore("rt-1");
    let n = 0;
    const exchange = vi.fn(async ({ refreshToken }: { refreshToken: string }) => { n += 1; return { accessToken: `at-${n}`, refreshToken: `rt-${n + 1}`, expiresIn: 3600, used: refreshToken }; });
    const auth = refreshingOAuthAuth({ clientId: "c", clientSecret: "s", store, exchange, now: () => clock });
    const [a, b] = await Promise.all([auth.getAccessToken(), auth.getAccessToken()]);
    expect([a, b]).toEqual(["at-1", "at-1"]);
    expect(exchange).toHaveBeenCalledTimes(1);
    expect(exchange.mock.calls[0]![0]).toMatchObject({ refreshToken: "rt-1", clientId: "c", clientSecret: "s" });
    expect(store.value).toBe("rt-2");
    clock += 3000 * 1000;
    expect(await auth.getAccessToken()).toBe("at-1");
    clock += 500 * 1000; // inside the 2-minute skew window
    expect(await auth.getAccessToken()).toBe("at-2");
    expect(exchange.mock.calls[1]![0]).toMatchObject({ refreshToken: "rt-2" });
    expect(store.value).toBe("rt-3");
  });

  it("refreshes after invalidate of the current token only", async () => {
    const store = memoryStore("rt-1");
    let n = 0;
    const auth = refreshingOAuthAuth({ clientId: "c", clientSecret: "s", store, exchange: async () => ({ accessToken: `at-${++n}`, refreshToken: `rt-${n + 1}` }) });
    expect(await auth.getAccessToken()).toBe("at-1");
    auth.invalidate("stale-other-token");
    expect(await auth.getAccessToken()).toBe("at-1");
    auth.invalidate("at-1");
    expect(await auth.getAccessToken()).toBe("at-2");
  });

  it("keeps a rotated token in memory when saving fails, and saves it on the next refresh", async () => {
    const store = memoryStore("rt-1");
    store.failNext = 3;
    const failures: unknown[] = [];
    let n = 0;
    const used: string[] = [];
    const auth = refreshingOAuthAuth({
      clientId: "c", clientSecret: "s", store,
      exchange: async ({ refreshToken }) => { used.push(refreshToken); n += 1; return { accessToken: `at-${n}`, refreshToken: `rt-${n + 1}` }; },
      onPersistFailure: (error) => failures.push(error),
    });
    expect(await auth.getAccessToken()).toBe("at-1");
    expect(failures).toHaveLength(1);
    expect(store.value).toBe("rt-1");
    auth.invalidate("at-1");
    expect(await auth.getAccessToken()).toBe("at-2");
    expect(used).toEqual(["rt-1", "rt-2"]);
    expect(store.value).toBe("rt-3");
  });

  it("explains a missing grant and a failed refresh", async () => {
    const empty = refreshingOAuthAuth({ clientId: "c", clientSecret: "s", store: memoryStore(), exchange: async () => ({ accessToken: "x" }) });
    await expect(empty.getAccessToken()).rejects.toThrow(/one-time sign-in/);
    const revoked = refreshingOAuthAuth({ clientId: "c", clientSecret: "s", store: memoryStore("rt"), exchange: async () => { throw new Error("Fiken OAuth token exchange failed (400)."); } });
    await expect(revoked.getAccessToken()).rejects.toThrow(/\(400\).*sign-in again/);
  });
});

describe("FikenClient with OAuth", () => {
  it("retries once with a fresh token after a 401", async () => {
    const store = memoryStore("rt-1");
    let n = 0;
    const auth = refreshingOAuthAuth({ clientId: "c", clientSecret: "s", store, exchange: async () => ({ accessToken: `at-${++n}`, refreshToken: `rt-${n + 1}` }) });
    const seen: string[] = [];
    const client = new FikenClient({
      auth,
      fetch: async (_url, init) => {
        const header = new Headers(init?.headers).get("authorization")!;
        seen.push(header);
        return header === "Bearer at-1" ? new Response("expired", { status: 401 }) : jsonResponse([{ slug: "acme" }]);
      },
    });
    expect(await client.listCompanies()).toEqual([{ slug: "acme" }]);
    expect(seen).toEqual(["Bearer at-1", "Bearer at-2"]);
  });

  it("does not loop on repeated 401s and keeps the friendly error", async () => {
    let calls = 0;
    const auth = refreshingOAuthAuth({ clientId: "c", clientSecret: "s", store: memoryStore("rt"), exchange: async () => ({ accessToken: `at-${calls}`, refreshToken: "rt" }) });
    const client = new FikenClient({ auth, fetch: async () => { calls += 1; return new Response("no", { status: 401 }); } });
    await expect(client.listCompanies()).rejects.toThrow(/401/);
    expect(calls).toBe(2);
  });

  it("does not retry 401s for static API keys", async () => {
    let calls = 0;
    const client = new FikenClient({ auth: apiKeyAuth("k"), fetch: async () => { calls += 1; return new Response("no", { status: 401 }); } });
    await expect(client.listCompanies()).rejects.toThrow(/401/);
    expect(calls).toBe(1);
  });
});

describe("company allowlist", () => {
  it("reads slugs from FIKEN_COMPANY_SLUGS", () => {
    expect(companySlugsFromEnv({ FIKEN_COMPANY_SLUGS: " fjordbyte-as, other-as ,," })).toEqual(["fjordbyte-as", "other-as"]);
    expect(companySlugsFromEnv({})).toBeUndefined();
  });

  it("finds the company in normalised URLs", () => {
    expect(companySlugOfUrl("https://api.fiken.no/api/v2/companies/acme/purchases?page=0")).toBe("acme");
    expect(companySlugOfUrl("https://api.fiken.no/api/v2/companies/acme/../other/purchases")).toBe("other");
    expect(companySlugOfUrl("https://api.fiken.no/api/v2/companies")).toBeUndefined();
  });

  it("filters the company list and blocks other companies before any request", async () => {
    const urls: string[] = [];
    const client = new FikenClient({
      auth: apiKeyAuth("k"),
      allowedCompanySlugs: ["Fjordbyte-AS"],
      fetch: async (url) => { urls.push(String(url)); return String(url).endsWith("/companies") ? jsonResponse([{ slug: "fjordbyte-as" }, { slug: "other-as" }]) : jsonResponse([]); },
    });
    expect(await client.listCompanies()).toEqual([{ slug: "fjordbyte-as" }]);
    await expect(client.listPurchases("other-as")).rejects.toThrow(/not in FIKEN_COMPANY_SLUGS/);
    await expect(client.listPurchases("fjordbyte-as/../other-as")).rejects.toThrow(/not in FIKEN_COMPANY_SLUGS/);
    await client.listPurchases("fjordbyte-as");
    expect(urls.filter((u) => u.includes("other-as"))).toHaveLength(0);
  });
});

describe("Key Vault token store", () => {
  it("validates the vault URL", () => {
    expect(checkVaultUrl("https://kv-fjordbyte-mcp.vault.azure.net/").hostname).toBe("kv-fjordbyte-mcp.vault.azure.net");
    expect(() => checkVaultUrl("http://kv.vault.azure.net")).toThrow();
    expect(() => checkVaultUrl("https://evil.example.com")).toThrow();
  });

  it("gets and sets the secret with a bearer token and handles a missing secret", async () => {
    const requests: Array<{ method: string; url: string; auth: string | null; body?: string }> = [];
    let stored: string | undefined;
    const store = new KeyVaultSecretStore("https://kv-test-01.vault.azure.net", "fiken-refresh-token", async () => "kv-token", async (url, init) => {
      requests.push({ method: init?.method ?? "GET", url: String(url), auth: new Headers(init?.headers).get("authorization"), body: init?.body as string | undefined });
      if (init?.method === "PUT") { stored = JSON.parse(String(init.body)).value; return jsonResponse({}); }
      return stored === undefined ? new Response("", { status: 404 }) : jsonResponse({ value: stored });
    });
    expect(await store.get()).toBeUndefined();
    await store.set("rt-secret");
    expect(await store.get()).toBe("rt-secret");
    expect(requests[0]).toMatchObject({ method: "GET", url: "https://kv-test-01.vault.azure.net/secrets/fiken-refresh-token?api-version=7.4", auth: "Bearer kv-token" });
    expect(requests[1]!.method).toBe("PUT");
  });

  it("reports vault errors without values", async () => {
    const store = new KeyVaultSecretStore("https://kv-test-01.vault.azure.net", "fiken-refresh-token", async () => "t", async () => new Response("forbidden rt-secret", { status: 403 }));
    await expect(store.get()).rejects.toThrow("Reading the refresh token from Key Vault failed (403).");
    await expect(store.set("rt-secret")).rejects.toThrow(/\(403\)\.$/);
  });

  it("gets and caches managed identity tokens", async () => {
    const calls: string[] = [];
    const source = managedIdentityTokenSource(
      { IDENTITY_ENDPOINT: "http://localhost:42356/msi/token", IDENTITY_HEADER: "hdr" },
      async (url, init) => { calls.push(`${String(url)}|${new Headers(init?.headers).get("x-identity-header")}`); return jsonResponse({ access_token: "mi-token", expires_on: String(Math.floor(Date.now() / 1000) + 3600) }); },
    );
    expect(await source()).toBe("mi-token");
    expect(await source()).toBe("mi-token");
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain("resource=https%3A%2F%2Fvault.azure.net");
    expect(calls[0]).toContain("|hdr");
    await expect(managedIdentityTokenSource({}, fetch)()).rejects.toThrow(/managed identity/);
  });
});

describe("hosted OAuth wiring", () => {
  it("builds a Key Vault OAuth client that refreshes through Fiken and rotates the stored token", async () => {
    let vaultValue = "rt-1";
    const seen: string[] = [];
    const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      seen.push(`${init?.method ?? "GET"} ${url.split("?")[0]}`);
      if (url.startsWith("http://localhost:42356/msi/token")) return jsonResponse({ access_token: "mi", expires_on: String(Math.floor(Date.now() / 1000) + 3600) });
      if (url.startsWith("https://kv-test-01.vault.azure.net/")) {
        if (init?.method === "PUT") { vaultValue = JSON.parse(String(init.body)).value; return jsonResponse({}); }
        return jsonResponse({ value: vaultValue });
      }
      if (url === "https://fiken.no/oauth/token") {
        expect(String(init?.body)).toContain("refresh_token=rt-1");
        return jsonResponse({ access_token: "at-1", refresh_token: "rt-2", expires_in: 3600 });
      }
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer at-1");
      return jsonResponse([{ slug: "fjordbyte-as" }, { slug: "other-as" }]);
    }) as typeof fetch;
    const client = keyVaultOAuthClientFromEnv({
      FIKEN_CLIENT_ID: "cid", FIKEN_CLIENT_SECRET: "csecret", FIKEN_KEYVAULT_URL: "https://kv-test-01.vault.azure.net",
      IDENTITY_ENDPOINT: "http://localhost:42356/msi/token", IDENTITY_HEADER: "hdr", FIKEN_COMPANY_SLUGS: "fjordbyte-as,other-as",
    }, fakeFetch);
    expect(await client.listCompanies()).toHaveLength(2);
    expect(vaultValue).toBe("rt-2");
    expect(seen).toContain("PUT https://kv-test-01.vault.azure.net/secrets/fiken-refresh-token");
  });

  it("requires client credentials and a vault URL", () => {
    expect(() => keyVaultOAuthClientFromEnv({ FIKEN_CLIENT_ID: "c" })).toThrow(/FIKEN_CLIENT_SECRET/);
  });

  it("parses --keyvault for the one-time sign-in", () => {
    expect(keyVaultTarget(["--keyvault", "https://kv-a.vault.azure.net"], {})).toEqual({ url: "https://kv-a.vault.azure.net", secretName: "fiken-refresh-token" });
    expect(keyVaultTarget(["--keyvault"], { FIKEN_KEYVAULT_URL: "https://kv-b.vault.azure.net", FIKEN_KEYVAULT_SECRET_NAME: "x" })).toEqual({ url: "https://kv-b.vault.azure.net", secretName: "x" });
    expect(keyVaultTarget([], {})).toBeUndefined();
    expect(() => keyVaultTarget(["--keyvault"], {})).toThrow(/vault URL/);
  });
});
