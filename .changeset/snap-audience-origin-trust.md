---
"@farcaster/snap": patch
"@farcaster/snap-hono": patch
---

Security: stop trusting client-supplied `X-Forwarded-Host` / `X-Forwarded-Proto` when checking a signed request's `audience`. The expected origin now comes from `SNAP_PUBLIC_BASE_URL` (Hono), an explicit `requestOrigin`, or the request URL. Snaps behind a reverse proxy that relied on the forwarded headers should set `SNAP_PUBLIC_BASE_URL`, or opt in with `trustForwardedHeaders` / `SNAP_TRUST_FORWARDED_HEADERS=true` only if the proxy overwrites those headers.
