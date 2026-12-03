#!/usr/bin/env node
import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { execFile } from "node:child_process";
import { loadEnvFiles } from "./env-file.js";
import {
  buildAuthorizeUrl,
  DEFAULT_REDIRECT_URI,
  exchangeAuthorizationCode,
  parseRedirectListen,
  persistFikenTokens,
} from "./oauth.js";
import { azureCliTokenSource, DEFAULT_KEYVAULT_SECRET_NAME, KeyVaultSecretStore, type RefreshTokenStore } from "./token-store.js";

/** `--keyvault <url>` (or FIKEN_KEYVAULT_URL with --keyvault) sends the refresh token to Key Vault instead of .env. */
export function keyVaultTarget(argv: string[], env: NodeJS.ProcessEnv = process.env): { url: string; secretName: string } | undefined {
  const index = argv.indexOf("--keyvault");
  if (index === -1) return undefined;
  const next = argv[index + 1];
  const url = next && !next.startsWith("--") ? next : env.FIKEN_KEYVAULT_URL?.trim();
  if (!url) throw new Error("--keyvault needs a vault URL (or set FIKEN_KEYVAULT_URL).");
  return { url, secretName: env.FIKEN_KEYVAULT_SECRET_NAME?.trim() || DEFAULT_KEYVAULT_SECRET_NAME };
}

export function openBrowser(url: string, platform: NodeJS.Platform = process.platform) {
  if (platform === "win32") {
    execFile("rundll32.exe", ["url.dll,FileProtocolHandler", url], { windowsHide: true });
    return;
  }
  execFile(platform === "darwin" ? "open" : "xdg-open", [url]);
}

function html(body: string): string {
  return `<!doctype html><html lang="en"><meta charset="utf-8"><title>Fiken</title><body style="font-family:sans-serif;padding:2rem">${body}</body></html>`;
}

export function listenForCode(options: {
  port: number;
  pathname: string;
  expectedState: string;
}): Promise<{ wait: Promise<string>; close: () => void; port: number }> {
  return new Promise((resolveListen, rejectListen) => {
    let settled = false;
    const wait = new Promise<string>((resolve, reject) => {
      const server = createServer((req: IncomingMessage, res: ServerResponse) => {
        let url: URL;
        try { url = new URL(req.url ?? "/", `http://127.0.0.1:${options.port}`); } catch {
          res.writeHead(400).end("bad request target");
          return;
        }
        if (url.pathname !== options.pathname) {
          res.writeHead(404);
          res.end();
          return;
        }
        if (req.method !== "GET") {
          res.writeHead(405, { allow: "GET" }).end();
          return;
        }
        const error = url.searchParams.get("error");
        const code = url.searchParams.get("code");
        const state = url.searchParams.get("state");
        if (state !== options.expectedState) {
          res.writeHead(400, { "content-type": "text/html; charset=utf-8" });
          res.end(html("<p>Invalid OAuth state. Return to the original sign-in window.</p>"));
          return;
        }
        if (error) {
          res.writeHead(400, { "content-type": "text/html; charset=utf-8" });
          res.end(html("<p>Fiken authorization was declined or failed. You can close this window.</p>"));
          server.close();
          reject(new Error("Fiken OAuth authorization was declined or failed. Retry sign-in."));
          return;
        }
        if (!code) {
          res.writeHead(400, { "content-type": "text/html; charset=utf-8" });
          res.end(html("<p>Missing code or bad state. You can close this window.</p>"));
          server.close();
          reject(new Error("OAuth callback missing code or state did not match."));
          return;
        }
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(html("<p>Fiken is connected. You can close this window.</p>"));
        server.close();
        resolve(code);
      });
      server.on("error", (error) => {
        if (!settled) {
          settled = true;
          rejectListen(error);
        } else {
          reject(error);
        }
      });
      server.listen(options.port, "127.0.0.1", () => {
        settled = true;
        const address = server.address();
        resolveListen({
          port: typeof address === "object" && address ? address.port : options.port,
          wait,
          close: () => server.close(),
        });
      });
    });
  });
}

export async function runFikenBrowserLogin(argv: string[] = process.argv.slice(2), storeFor: (target: { url: string; secretName: string }) => RefreshTokenStore = (target) => new KeyVaultSecretStore(target.url, target.secretName, azureCliTokenSource())) {
  loadEnvFiles();
  const vault = keyVaultTarget(argv);
  const store = vault ? storeFor(vault) : undefined;
  const clientId = process.env.FIKEN_CLIENT_ID?.trim();
  const clientSecret = process.env.FIKEN_CLIENT_SECRET?.trim();
  const redirectUri = process.env.FIKEN_REDIRECT_URI?.trim() || DEFAULT_REDIRECT_URI;
  if (!clientId || !clientSecret) {
    throw new Error(
      "Set FIKEN_CLIENT_ID and FIKEN_CLIENT_SECRET in the repo-root .env (Fiken → Ny app). Redirect URI must match FIKEN_REDIRECT_URI (default http://localhost:3333/callback).",
    );
  }
  const listen = parseRedirectListen(redirectUri);
  const state = randomBytes(16).toString("hex");
  const authorizeUrl = buildAuthorizeUrl({ clientId, redirectUri, state });
  const session = await listenForCode({
    port: listen.port,
    pathname: listen.pathname,
    expectedState: state,
  });
  console.error(`Listening on ${redirectUri}`);
  console.error(`Using redirect_uri=${redirectUri} (must match the Fiken app allow-list exactly).`);
  console.error("Opening Fiken in your browser. Approve the app.");
  openBrowser(authorizeUrl);
  try {
    const code = await session.wait;
    const tokens = await exchangeAuthorizationCode({
      clientId,
      clientSecret,
      code,
      redirectUri,
      state,
    });
    if (store && vault) {
      if (!tokens.refreshToken) throw new Error("Fiken returned no refresh token, so the hosted server cannot stay signed in. Check the app's settings.");
      await store.set(tokens.refreshToken);
      console.error(`Saved the Fiken refresh token to Key Vault secret "${vault.secretName}". Nothing was written to .env.`);
      return;
    }
    const file = persistFikenTokens(tokens);
    console.error(
      `Saved FIKEN_API_TOKEN${tokens.refreshToken ? " and FIKEN_REFRESH_TOKEN" : ""} to ${file}`,
    );
  } finally {
    session.close();
  }
}

function invokedAsScript(): boolean {
  const entry = process.argv[1]?.replaceAll("\\", "/") ?? "";
  return entry.endsWith("/auth.ts") || entry.endsWith("/auth.js");
}

if (invokedAsScript()) {
  runFikenBrowserLogin().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    if (message.includes("EADDRINUSE")) {
      console.error(
        `Port is busy. Set FIKEN_REDIRECT_URI to a free port, add that URI on the Fiken app, then retry.`,
      );
    }
    console.error(message);
    process.exit(1);
  });
}
