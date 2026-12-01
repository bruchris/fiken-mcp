# Owner-hosted Fiken MCP

The HTTP entrypoint is an always-on Node server. Use a VPS or Docker host with TLS; it cannot run unchanged as a Vercel function or Cloudflare Worker. Routes are GET / (landing), GET /healthz and Streamable HTTP /mcp. The vendor domain and tenant-aware OAuth are not yet deployed.

## API-key mode

Set MCP_AUTH_TOKEN and FIKEN_API_TOKEN in your host environment, then run npm run http:fiken. The default is loopback port 3001. Fiken restricts personal-key use in third-party applications; obtain required OAuth/vendor authorization before offering an integration to other firms. See [Fiken API documentation](https://api.fiken.no/api/v2/docs/).

Docker Compose reads an uncommitted root .env for interpolation and binds port 3001 on 127.0.0.1. Never print resolved Compose configuration or container environments. Start with docker compose up --build -d and put a TLS reverse proxy in front of the loopback port. If Cloudflare proxies the origin, enforce equivalent authentication at the origin and do not cache authenticated responses.

Requests with an Origin header are denied unless that exact origin is in MCP_ALLOWED_ORIGINS. Native clients without Origin still require the bearer token. Wildcards are unsupported. Remote MCP disables filesystem uploads and download destination paths; local stdio retains explicit filesystem operations. Receipt downloads can return bytes to the model.

Remote receipt attachments use `url` or `contentBase64` instead of a path. For `url`, the server downloads the file itself over HTTPS: every redirect is re-checked, the socket refuses loopback, private, link-local and metadata addresses at connect time, bodies are capped at 15 MB and must sniff as PDF, PNG, JPEG or GIF. Query strings (pre-signed tokens) are never echoed in tool results. Restrict hosts with `FIKEN_UPLOAD_URL_ALLOWED_HOSTS` (comma separated; a leading dot allows subdomains) or turn URL fetching off with `FIKEN_UPLOAD_URL_FETCH=off`.

## Owner OAuth mode

Use your registered vendor app and npm run auth:fiken; the default redirect is http://localhost:3333/callback. Client secrets and refreshed tokens stay in the owner's local .env; none are distributed in npm.

For Docker, set FIKEN_OAUTH_ENV_FILE to an existing absolute private file containing only Fiken client ID/secret and current refresh token, writable by UID 1000. Then use:

```sh
docker compose -f docker-compose.yml -f docker-compose.oauth.yml up -d
```

Do not mount a shared credential file. Startup refresh persists rotated tokens into the mounted file; do not override it with a stale environment refresh token. Long-running production OAuth needs coordinated refresh/reconnection. Restarting is an owner-testing limitation, not unattended production support.

## Claude custom connector

Add the HTTPS `/mcp` URL as a custom connector with no sign-in and a request header `Authorization: Bearer <MCP_AUTH_TOKEN>`. Scheduled tasks in Claude can then use the connector unattended.

## Azure Container Apps

Build the image from `deploy/fiken.Dockerfile`, push it to a registry the app can pull from, and run it with external HTTPS ingress on the image's port. Set `HOST=0.0.0.0`, and store `FIKEN_API_TOKEN` and `MCP_AUTH_TOKEN` as Container Apps secrets referenced by environment variables. Point the health probe at `/healthz`. It can share a Container Apps environment with the Folio server; keep separate apps so credentials and rollbacks stay independent.

## Operations

Verify health 200, missing bearer 401, denied Origin 403 and valid MCP initialization over HTTPS. Use synthetic credentials in automated checks; live bookkeeping writes need separate approval.

Images run as UID 1000 with production dependencies. Rotate exposed credentials, redact authorization headers from proxy logs and retain the previous image for rollback. Build release images only from this repository and its single-vendor lockfile. Never copy a private application lockfile into it.
