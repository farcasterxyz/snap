import type { Hono } from "hono";
import { cors } from "hono/cors";
import {
  MEDIA_TYPE,
  type SnapFunction,
  ACTION_TYPE_GET,
  SNAP_PAYLOAD_HEADER,
} from "@farcaster/snap";
import {
  originFromRequest,
  parseRequest,
  type SnapReplayStore,
} from "@farcaster/snap/server";
import { brandedFallbackHtml } from "./fallback";
import { payloadToResponse, snapHeaders } from "./payloadToResponse";
import { renderSnapPage } from "./renderSnapPage";
import {
  renderSnapPageToPng,
  renderWithDedup,
  etagForPage,
  type OgOptions,
} from "./og-image";

export type SnapOpenGraphMeta = {
  title?: string;
  description?: string;
};

export type SnapHandlerOptions = {
  /**
   * Route path to register GET and POST handlers on.
   * @default "/"
   */
  path?: string;

  /**
   * When true, skip JFS signature verification only. POST bodies must still be a JFS envelope:
   * JSON `{ header, payload, signature }` or the same compact dot-separated string as GET’s `X-Snap-Payload`.
   * When omitted, default to {@link envSkipJFSVerification}.
   */
  skipJFSVerification?: boolean;

  /**
   * Raw HTML string for the browser fallback page. When set, takes precedence
   * over the default branded fallback.
   */
  fallbackHtml?: string;

  /**
   * Open Graph title/description overrides for the HTML fallback page meta tags
   * (and document title). When a field is omitted, the usual extraction from snap
   * UI or branded defaults applies.
   */
  openGraph?: SnapOpenGraphMeta;

  /**
   * Open Graph configuration. Set to `false` to disable OG tag injection and
   * the `/~/og-image` route. Pass an `OgOptions` object to customize rendering.
   * @default true
   */
  og?: boolean | OgOptions;

  /**
   * Derive this snap's public origin from `X-Forwarded-Proto` / `X-Forwarded-Host`
   * when `SNAP_PUBLIC_BASE_URL` is not set. Only enable this behind a reverse
   * proxy that overwrites those headers. Clients can send any value, so trusting
   * them on a directly reachable server lets a request signed for another snap
   * pass the audience check. Prefer setting `SNAP_PUBLIC_BASE_URL` instead.
   * When omitted, defaults to the `SNAP_TRUST_FORWARDED_HEADERS` env var (`true`/`1`/`yes`).
   * @default false
   */
  trustForwardedHeaders?: boolean;

  /**
   * Reject signed requests that do not carry a signed `target` URL. Leave this
   * off until the clients your users run send `target`.
   * @default false
   */
  requireTarget?: boolean;

  /**
   * Store used to accept each signed payload nonce only once. When set,
   * signed requests without a `nonce` are rejected. See `createMemoryReplayStore`
   * in `@farcaster/snap/server` for a single-process store.
   */
  replayStore?: SnapReplayStore;
};

/**
 * Register GET and POST snap handlers on `app` at `options.path` (default `/`).
 *
 * - GET  → calls `snapFn(ctx)` with `ctx.action.type === "get"` and returns the response.
 * - POST → parses the JFS envelope (JSON object or compact string); verifies via {@link verifyJFSRequestBody} unless
 *          `skipJFSVerification` is true, then calls `snapFn(ctx)` with the parsed post action and returns the response.
 *
 * All parsing, schema validation, signature verification, and error responses
 * are handled automatically. `ctx.request` is the raw `Request` so handlers
 * can read query params, headers, or the URL when needed.
 */
export function registerSnapHandler(
  app: Hono,
  snapFn: SnapFunction,
  options: SnapHandlerOptions = {},
): void {
  const path = options.path ?? "/";
  const ogEnabled = options.og !== false;
  const ogOptions =
    typeof options.og === "object" ? options.og : ogEnabled ? {} : undefined;
  const trustForwardedHeaders =
    options.trustForwardedHeaders ?? envTrustForwardedHeaders();
  warnIfPublicOriginUnset();
  const originOf = (request: Request) =>
    snapOriginFromRequest(request, trustForwardedHeaders);

  app.use(path, cors({ origin: "*" }));

  // ─── /~/og-image PNG route ────────────────────────────
  if (ogEnabled && ogOptions) {
    const imgPath = ogImagePath(path);

    app.get(imgPath, async (c) => {
      const resourcePath = resourcePathFromRequest(c.req.url);
      const key = resourcePath;

      const renderFn = async (): Promise<{ png: Uint8Array; etag: string }> => {
        const snap = await snapFn({
          action: { type: ACTION_TYPE_GET },
          request: stripAuthHeaders(c.req.raw),
        });
        const snapJson = JSON.stringify(snap);
        const etag = etagForPage(snapJson);
        const t0 = Date.now();
        const png = await renderSnapPageToPng(snap, ogOptions);
        const elapsed = Date.now() - t0;
        return { png, etag, elapsed } as { png: Uint8Array; etag: string } & {
          elapsed: number;
        };
      };

      try {
        // Adapter cache check
        const adapter = ogOptions.cache;
        if (adapter) {
          const hit = await adapter.get(key);
          if (hit) {
            return new Response(hit.png as BodyInit, {
              status: 200,
              headers: {
                "Content-Type": "image/png",
                ETag: hit.etag,
                "X-OG-Cache": "HIT",
                ...ogCacheHeaders(ogOptions),
              },
            });
          }
        }

        const result = await renderWithDedup(key, async () => {
          const r = await renderFn();
          return r;
        });

        const { png, etag } = result;
        const elapsed = (result as typeof result & { elapsed?: number })
          .elapsed;

        if (adapter) {
          await adapter
            .set(key, { png, etag }, ogOptions.cdnMaxAge ?? 86400)
            .catch(() => undefined);
        }

        return new Response(png as BodyInit, {
          status: 200,
          headers: {
            "Content-Type": "image/png",
            ETag: etag,
            "X-OG-Cache": "MISS",
            ...(elapsed != null ? { "X-OG-Render-Ms": String(elapsed) } : {}),
            ...ogCacheHeaders(ogOptions),
          },
        });
      } catch {
        return new Response(null, {
          status: 500,
          headers: { "Cache-Control": "no-store" },
        });
      }
    });
  }

  // ─── Main snap route ───────────────────────────────────
  app.get(path, async (c) => {
    const resourcePath = resourcePathFromRequest(c.req.url);
    const accept = c.req.header("Accept");
    if (!clientWantsSnapResponse(accept)) {
      const fallbackHtml =
        options.fallbackHtml ??
        (await getFallbackHtml(
          c.req.raw,
          snapFn,
          originOf(c.req.raw),
          ogEnabled ? originOf(c.req.raw) + ogImagePath(path) : undefined,
          options.openGraph,
        ));
      return new Response(fallbackHtml, {
        status: 200,
        headers: snapHeaders(resourcePath, "text/html", [
          MEDIA_TYPE,
          "text/html",
        ]),
      });
    }

    const skipJFSVerification =
      options.skipJFSVerification !== undefined
        ? options.skipJFSVerification
        : envSkipJFSVerification();

    const parsed = await parseRequest(c.req.raw, {
      skipJFSVerification,
      requestOrigin: originOf(c.req.raw),
      publicBasePath: envPublicBasePath(),
      requireTarget: options.requireTarget,
      replayStore: options.replayStore,
    });

    if (!parsed.success) {
      const msg =
        "message" in parsed.error
          ? parsed.error.message
          : "failed to parse request";
      return c.json({ error: msg }, 400);
    }

    const response = await snapFn({
      action: parsed.action,
      request: c.req.raw,
    });

    return payloadToResponse(response, {
      resourcePath,
      mediaTypes: [MEDIA_TYPE, "text/html"],
    });
  });

  app.post(path, async (c) => {
    const raw = c.req.raw;
    const skipJFSVerification =
      options.skipJFSVerification !== undefined
        ? options.skipJFSVerification
        : envSkipJFSVerification();

    const parsed = await parseRequest(raw, {
      skipJFSVerification,
      requestOrigin: originOf(raw),
      publicBasePath: envPublicBasePath(),
      requireTarget: options.requireTarget,
      replayStore: options.replayStore,
    });

    if (!parsed.success) {
      const err = parsed.error;
      switch (err.type) {
        case "method_not_allowed":
          return c.json({ error: err.message }, 405);
        case "invalid_json":
          return c.json({ error: err.message }, 400);
        case "validation":
          return c.json(
            { error: "invalid POST body", issues: err.issues },
            400,
          );
        case "replay":
        case "origin_mismatch":
        case "target_mismatch":
          return c.json({ error: err.message }, 400);
        case "signature":
        case "fid_mismatch":
          return c.json({ error: err.message }, 401);
        default: {
          const _exhaustive: never = err;
          throw new Error(`unexpected parse error: ${String(_exhaustive)}`);
        }
      }
    }

    const response = await snapFn({
      action: parsed.action,
      request: raw,
    });

    return payloadToResponse(response, {
      resourcePath: resourcePathFromRequest(raw.url),
      mediaTypes: [MEDIA_TYPE, "text/html"],
    });
  });
}

// ─── Helpers ──────────────────────────────────────────────

function ogImagePath(snapPath: string): string {
  let end = snapPath.length;
  while (end > 0 && snapPath[end - 1] === "/") end--;
  const p = snapPath.slice(0, end) || "/";
  return p === "/" ? "/~/og-image" : `${p}/~/og-image`;
}

function ogCacheHeaders(
  opts: import("./og-image").OgOptions,
): Record<string, string> {
  const cdnMaxAge = opts.cdnMaxAge ?? 86400;
  const browserMaxAge = opts.browserMaxAge ?? 60;
  return {
    "Cache-Control": `public, max-age=${browserMaxAge}, s-maxage=${cdnMaxAge}, stale-while-revalidate=604800`,
  };
}

function stripAuthHeaders(request: Request): Request {
  const headers = new Headers(request.headers);
  headers.delete("cookie");
  headers.delete("authorization");
  headers.delete(SNAP_PAYLOAD_HEADER);
  return new Request(request.url, { method: request.method, headers });
}

function resourcePathFromRequest(url: string): string {
  const u = new URL(url);
  return u.pathname + u.search;
}

async function getFallbackHtml(
  request: Request,
  snapFn: SnapFunction,
  origin: string,
  ogImageUrl?: string,
  openGraph?: SnapOpenGraphMeta,
): Promise<string> {
  const siteName =
    process.env.SNAP_OG_SITE_NAME?.trim() ||
    process.env.OG_SITE_NAME?.trim() ||
    undefined;
  const resourcePath = resourcePathFromRequest(request.url);

  try {
    const snap = await snapFn({
      action: { type: ACTION_TYPE_GET },
      request: stripAuthHeaders(request),
    });
    return renderSnapPage(snap, origin, {
      ogImageUrl,
      resourcePath,
      siteName,
      openGraph,
    });
  } catch {
    return brandedFallbackHtml(origin, {
      ogImageUrl,
      resourcePath,
      siteName,
      title: openGraph?.title,
      description: openGraph?.description,
    });
  }
}

function snapOriginFromRequest(
  request: Request,
  trustForwardedHeaders: boolean,
): string {
  const fromEnv = process.env.SNAP_PUBLIC_BASE_URL?.trim();
  if (fromEnv) {
    try {
      return new URL(fromEnv).origin;
    } catch {
      return fromEnv.replace(/\/$/, "");
    }
  }

  return originFromRequest(request, { trustForwardedHeaders });
}

function envPublicBasePath(): string | undefined {
  const fromEnv = process.env.SNAP_PUBLIC_BASE_URL?.trim();
  if (!fromEnv) return undefined;
  try {
    return new URL(fromEnv).pathname;
  } catch {
    return undefined;
  }
}

function envTrustForwardedHeaders(): boolean {
  const v = process.env.SNAP_TRUST_FORWARDED_HEADERS?.trim().toLowerCase();
  return v === "1" || v === "true" || v === "yes";
}

let warnedPublicOriginUnset = false;

function warnIfPublicOriginUnset(): void {
  if (warnedPublicOriginUnset) return;
  if (process.env.NODE_ENV !== "production") return;
  if (process.env.SNAP_PUBLIC_BASE_URL?.trim()) return;
  warnedPublicOriginUnset = true;
  console.warn(
    "[@farcaster/snap-hono] SNAP_PUBLIC_BASE_URL is not set. Signed requests are checked against the request URL origin. Set SNAP_PUBLIC_BASE_URL to your public origin (for example https://my-snap.example) so the audience check does not depend on the Host header.",
  );
}

function clientWantsSnapResponse(accept: string | undefined): boolean {
  if (!accept || accept.trim() === "") return false;
  const want = MEDIA_TYPE.toLowerCase();
  for (const part of accept.split(",")) {
    const media = part.trim().split(";")[0]?.trim().toLowerCase();
    if (media === want) return true;
  }
  return false;
}

function envSkipJFSVerification(): boolean {
  const v = process.env.SKIP_JFS_VERIFICATION?.trim().toLowerCase();
  if (v === "1" || v === "true" || v === "yes") return true;
  return false;
}
