import { apiKeyAuth, FikenClient } from "./client.js";
import { loadEnvFiles } from "./env-file.js";
import { exchangeRefreshToken, persistFikenTokens } from "./oauth.js";
import { refreshingOAuthAuth } from "./oauth-refresh.js";
import { DEFAULT_KEYVAULT_SECRET_NAME, KeyVaultSecretStore, managedIdentityTokenSource } from "./token-store.js";

export { loadEnvFiles } from "./env-file.js";

export async function refreshFikenAccessToken(
  fetchImpl: typeof fetch = fetch,
): Promise<string | undefined> {
  loadEnvFiles();
  const refreshToken = process.env.FIKEN_REFRESH_TOKEN?.trim();
  const clientId = process.env.FIKEN_CLIENT_ID?.trim();
  const clientSecret = process.env.FIKEN_CLIENT_SECRET?.trim();
  if (!refreshToken || !clientId || !clientSecret) {
    return undefined;
  }
  const tokens = await exchangeRefreshToken(
    { clientId, clientSecret, refreshToken },
    fetchImpl,
  );
  process.env.FIKEN_API_TOKEN = tokens.accessToken;
  if (tokens.refreshToken) {
    process.env.FIKEN_REFRESH_TOKEN = tokens.refreshToken;
  }
  if (fetchImpl === fetch) {
    persistFikenTokens(tokens);
  }
  return tokens.accessToken;
}

/** Optional allowlist: FIKEN_COMPANY_SLUGS=company-a,company-b */
export function companySlugsFromEnv(env: NodeJS.ProcessEnv = process.env): string[] | undefined {
  const slugs = env.FIKEN_COMPANY_SLUGS?.split(",").map((slug) => slug.trim()).filter(Boolean);
  return slugs?.length ? slugs : undefined;
}

/**
 * Unattended OAuth for hosted servers: the refresh token lives in Azure Key Vault
 * (read and rotated with the app's managed identity) instead of a local .env file.
 * Enabled by FIKEN_TOKEN_STORE=azure-keyvault.
 */
export function keyVaultOAuthClientFromEnv(env: NodeJS.ProcessEnv = process.env, fetchImpl: typeof fetch = fetch): FikenClient {
  const clientId = env.FIKEN_CLIENT_ID?.trim();
  const clientSecret = env.FIKEN_CLIENT_SECRET?.trim();
  const vaultUrl = env.FIKEN_KEYVAULT_URL?.trim();
  if (!clientId || !clientSecret || !vaultUrl) {
    throw new Error("FIKEN_TOKEN_STORE=azure-keyvault needs FIKEN_CLIENT_ID, FIKEN_CLIENT_SECRET and FIKEN_KEYVAULT_URL.");
  }
  const store = new KeyVaultSecretStore(
    vaultUrl,
    env.FIKEN_KEYVAULT_SECRET_NAME?.trim() || DEFAULT_KEYVAULT_SECRET_NAME,
    managedIdentityTokenSource(env, fetchImpl),
    fetchImpl,
  );
  const auth = refreshingOAuthAuth({
    clientId,
    clientSecret,
    store,
    fetch: fetchImpl,
    onPersistFailure: () => console.error("Warning: could not save the rotated Fiken refresh token to Key Vault; keeping it in memory and retrying on the next refresh."),
  });
  return new FikenClient({ auth, allowedCompanySlugs: companySlugsFromEnv(env), fetch: fetchImpl });
}

export async function fikenClientFromEnv(): Promise<FikenClient> {
  loadEnvFiles();
  if (process.env.FIKEN_TOKEN_STORE?.trim().toLowerCase() === "azure-keyvault") {
    return keyVaultOAuthClientFromEnv();
  }
  const refreshed = await refreshFikenAccessToken();
  const token = refreshed ?? process.env.FIKEN_API_TOKEN?.trim();
  if (!token) {
    throw new Error(
      "FIKEN_API_TOKEN is not set. Run `npm run auth:fiken` from the repo root (needs FIKEN_CLIENT_ID and FIKEN_CLIENT_SECRET), or put a personal API token in .env.",
    );
  }
  return new FikenClient({ auth: apiKeyAuth(token), allowedCompanySlugs: companySlugsFromEnv() });
}
