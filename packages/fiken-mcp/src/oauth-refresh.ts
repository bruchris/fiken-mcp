import type { AuthProvider } from "./client.js";
import { exchangeRefreshToken, type FikenTokenSet } from "./oauth.js";
import type { RefreshTokenStore } from "./token-store.js";

export type RefreshingOAuthOptions = {
  clientId: string;
  clientSecret: string;
  store: RefreshTokenStore;
  fetch?: typeof fetch;
  now?: () => number;
  exchange?: (input: { clientId: string; clientSecret: string; refreshToken: string }, fetchImpl?: typeof fetch) => Promise<FikenTokenSet>;
  /** Refresh this long before the access token expires. */
  skewMs?: number;
  /** Assumed lifetime when Fiken omits expires_in. */
  defaultLifetimeSec?: number;
  /** Called (without token values) when a rotated refresh token could not be saved. */
  onPersistFailure?: (error: unknown) => void;
};

export class FikenOAuthError extends Error {}

/**
 * OAuth provider for unattended servers: refreshes the access token shortly before it
 * expires or after a 401, runs one refresh at a time, and saves every rotated refresh
 * token to the store before using the new access token. If saving fails, the newest
 * refresh token is kept in memory and saving is retried on the next refresh, so a
 * temporary Key Vault outage does not lose the grant while the process lives.
 */
export function refreshingOAuthAuth(options: RefreshingOAuthOptions): AuthProvider & { invalidate(rejectedToken: string): void } {
  const now = options.now ?? Date.now;
  const exchange = options.exchange ?? exchangeRefreshToken;
  const skewMs = options.skewMs ?? 120_000;
  const defaultLifetimeSec = options.defaultLifetimeSec ?? 3600;
  let accessToken: string | undefined;
  let expiresAt = 0;
  let unsavedRefreshToken: string | undefined;
  let inflight: Promise<string> | undefined;

  async function persist(refreshToken: string): Promise<void> {
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      try {
        await options.store.set(refreshToken);
        unsavedRefreshToken = undefined;
        return;
      } catch (error) {
        if (attempt === 3) {
          unsavedRefreshToken = refreshToken;
          options.onPersistFailure?.(error);
          return;
        }
      }
    }
  }

  async function refresh(): Promise<string> {
    if (unsavedRefreshToken) await persist(unsavedRefreshToken);
    const refreshToken = unsavedRefreshToken ?? (await options.store.get());
    if (!refreshToken) {
      throw new FikenOAuthError("No Fiken refresh token is stored. Run the one-time sign-in (npm run auth:fiken -- --keyvault <vault-url>).");
    }
    let tokens: FikenTokenSet;
    try {
      tokens = await exchange({ clientId: options.clientId, clientSecret: options.clientSecret, refreshToken }, options.fetch);
    } catch (error) {
      throw new FikenOAuthError(`${error instanceof Error ? error.message : "Fiken OAuth refresh failed."} If the grant was revoked or expired, run the one-time sign-in again.`);
    }
    if (tokens.refreshToken && tokens.refreshToken !== refreshToken) await persist(tokens.refreshToken);
    accessToken = tokens.accessToken;
    expiresAt = now() + Math.max(60, tokens.expiresIn ?? defaultLifetimeSec) * 1000;
    return accessToken;
  }

  return {
    async getAccessToken() {
      if (accessToken && now() < expiresAt - skewMs) return accessToken;
      inflight ??= refresh().finally(() => { inflight = undefined; });
      return inflight;
    },
    invalidate(rejectedToken: string) {
      if (accessToken === rejectedToken) {
        accessToken = undefined;
        expiresAt = 0;
      }
    },
  };
}
