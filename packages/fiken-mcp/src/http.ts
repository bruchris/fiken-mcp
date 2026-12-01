#!/usr/bin/env node
import { createServer } from "./server.js";
import { fikenClientFromEnv, loadEnvFiles } from "./env.js";
import { renderFikenLandingPage } from "./landing.js";
import { listenMcpHttp, requireMcpAuthToken } from "./mcp-http.js";
import { allowedHostsFromEnv, urlFetchDisabledByEnv } from "./receipt-source.js";

function allowedOriginsFromEnv(): string[] | undefined {
  return process.env.MCP_ALLOWED_ORIGINS?.split(",")
    .map((origin) => origin.trim())
    .filter(Boolean);
}

async function main(): Promise<void> {
  loadEnvFiles();
  const token = requireMcpAuthToken();
  const port = Number(process.env.PORT ?? 3001);
  const host = process.env.HOST ?? "127.0.0.1";
  const fiken = await fikenClientFromEnv();
  await listenMcpHttp({
    name: "fiken-mcp",
    token,
    host,
    port,
    landingHtml: renderFikenLandingPage(),
    createServer: () => createServer(fiken, { allowLocalFiles: false, urlFetch: { allowedHosts: allowedHostsFromEnv(), disabled: urlFetchDisabledByEnv() } }),
    allowedOrigins: allowedOriginsFromEnv(),
  });
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(message);
  process.exit(1);
});
