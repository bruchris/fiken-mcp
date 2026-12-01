# Changelog

## Unreleased

- `fiken_attach_to_purchase` accepts `url` (server-side HTTPS download with SSRF guards, redirect re-validation, size cap and content sniffing) and `contentBase64`, so receipts can be attached from a remote MCP deployment. Local `path` remains stdio-only.
- Same-named attachments are skipped unless `allowDuplicate` is set, making scheduled runs safe to repeat.
- `FIKEN_UPLOAD_URL_ALLOWED_HOSTS` and `FIKEN_UPLOAD_URL_FETCH` configure URL fetching.
- Dependencies: zod 4, vitest 5, MCP SDK 1.32 (clears npm audit advisories).

## 0.1.0

- Initial release candidate with typed client, CLI, stdio MCP and private-bearer HTTP.
- Add origin validation, remote filesystem restrictions, safe errors and release smoke coverage.

Npm publication is pending.
