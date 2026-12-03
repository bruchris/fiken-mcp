import { execFile } from "node:child_process";

/** Where the long-lived Fiken refresh token lives between restarts. */
export type RefreshTokenStore = {
  get(): Promise<string | undefined>;
  set(value: string): Promise<void>;
};

export class TokenStoreError extends Error {}

const VAULT_RESOURCE = "https://vault.azure.net";
const KEY_VAULT_API_VERSION = "7.4";
export const DEFAULT_KEYVAULT_SECRET_NAME = "fiken-refresh-token";

export type AccessTokenSource = () => Promise<string>;

/**
 * Azure managed identity token for Key Vault, as exposed to Container Apps and App Service
 * through IDENTITY_ENDPOINT / IDENTITY_HEADER. Cached until five minutes before expiry.
 */
export function managedIdentityTokenSource(
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: typeof fetch = fetch,
  now: () => number = Date.now,
): AccessTokenSource {
  let cached: { token: string; expiresAt: number } | undefined;
  return async () => {
    if (cached && now() < cached.expiresAt - 5 * 60_000) return cached.token;
    const endpoint = env.IDENTITY_ENDPOINT?.trim();
    const header = env.IDENTITY_HEADER?.trim();
    if (!endpoint || !header) {
      throw new TokenStoreError("No managed identity is available (IDENTITY_ENDPOINT/IDENTITY_HEADER are not set). Enable a managed identity on the app.");
    }
    const url = new URL(endpoint);
    url.searchParams.set("resource", VAULT_RESOURCE);
    url.searchParams.set("api-version", "2019-08-01");
    const clientId = env.AZURE_CLIENT_ID?.trim();
    if (clientId) url.searchParams.set("client_id", clientId);
    let response: Response;
    try {
      response = await fetchImpl(url, { headers: { "X-IDENTITY-HEADER": header } });
    } catch {
      throw new TokenStoreError("Could not reach the managed identity endpoint.");
    }
    if (!response.ok) throw new TokenStoreError(`Managed identity token request failed (${response.status}).`);
    const data = (await response.json().catch(() => ({}))) as { access_token?: string; expires_on?: string | number };
    if (!data.access_token) throw new TokenStoreError("Managed identity returned no access token.");
    const expiresOn = Number(data.expires_on);
    cached = { token: data.access_token, expiresAt: Number.isFinite(expiresOn) && expiresOn > 0 ? expiresOn * 1000 : now() + 30 * 60_000 };
    return cached.token;
  };
}

/** Key Vault token from the signed-in Azure CLI, for the one-time local sign-in. */
export function azureCliTokenSource(run: typeof execFile = execFile): AccessTokenSource {
  return () => new Promise((resolve, reject) => {
    const windows = process.platform === "win32";
    run(
      windows ? "az.cmd" : "az",
      ["account", "get-access-token", "--resource", VAULT_RESOURCE, "--query", "accessToken", "-o", "tsv"],
      { windowsHide: true, shell: windows, timeout: 60_000 },
      (error, stdout) => {
        const token = String(stdout ?? "").trim();
        if (error || !token) {
          reject(new TokenStoreError("Azure CLI could not issue a Key Vault token. Run `az login` and check you can write secrets in the vault."));
          return;
        }
        resolve(token);
      },
    );
  });
}

export function checkVaultUrl(raw: string): URL {
  let url: URL;
  try { url = new URL(raw); } catch { throw new TokenStoreError("FIKEN_KEYVAULT_URL is not a valid URL."); }
  if (url.protocol !== "https:" || !/^[a-z0-9-]{3,24}\.vault\.azure\.net$/i.test(url.hostname)) {
    throw new TokenStoreError("FIKEN_KEYVAULT_URL must look like https://<name>.vault.azure.net.");
  }
  return url;
}

/** One Key Vault secret holding the current refresh token. Values are never logged. */
export class KeyVaultSecretStore implements RefreshTokenStore {
  private readonly secretUrl: string;

  constructor(
    vaultUrl: string,
    secretName: string,
    private readonly getToken: AccessTokenSource,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {
    if (!/^[0-9a-zA-Z-]{1,127}$/.test(secretName)) throw new TokenStoreError("Key Vault secret names may only contain letters, digits and dashes.");
    const base = checkVaultUrl(vaultUrl);
    this.secretUrl = `${base.origin}/secrets/${secretName}?api-version=${KEY_VAULT_API_VERSION}`;
  }

  async get(): Promise<string | undefined> {
    const response = await this.call("GET");
    if (response.status === 404) return undefined;
    if (!response.ok) throw new TokenStoreError(`Reading the refresh token from Key Vault failed (${response.status}).`);
    const data = (await response.json().catch(() => ({}))) as { value?: string };
    const value = data.value?.trim();
    return value ? value : undefined;
  }

  async set(value: string): Promise<void> {
    const response = await this.call("PUT", JSON.stringify({ value, contentType: "fiken-oauth-refresh-token" }));
    if (!response.ok) throw new TokenStoreError(`Saving the refresh token to Key Vault failed (${response.status}).`);
  }

  private async call(method: "GET" | "PUT", body?: string): Promise<Response> {
    const token = await this.getToken();
    try {
      return await this.fetchImpl(this.secretUrl, {
        method,
        headers: { authorization: `Bearer ${token}`, ...(body ? { "content-type": "application/json" } : {}) },
        body,
      });
    } catch {
      throw new TokenStoreError("Could not reach Key Vault.");
    }
  }
}
