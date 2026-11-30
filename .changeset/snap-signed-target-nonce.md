---
"@farcaster/snap": minor
"@farcaster/snap-hono": minor
---

Bind signed snap payloads to one snap and add optional single-use nonces. Payloads may carry a signed `target` (the full URL the client called); when present, its origin and path must match the request, so a payload signed for one snap is rejected by another snap on the same origin. Set `requireTarget` to require it. Pass a `replayStore` (for example `createMemoryReplayStore()`) to accept each `nonce` only once per FID.
