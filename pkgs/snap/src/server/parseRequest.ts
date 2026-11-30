import { z } from "zod";
import {
  ACTION_TYPE_TRANSACTION_RESULT,
  ACTION_TYPE_GET,
  ACTION_TYPE_POST,
  getPayloadSchema,
  payloadSchema,
  transactionResultPayloadSchema,
  type SnapAction,
  type SnapPayload,
  type SnapGetPayload,
  type SnapTransactionResultPayload,
} from "../schemas";
import { decodePayload, parseJfs, verifyJFS } from "./verify";
import { SNAP_PAYLOAD_HEADER } from "../constants";

const DEFAULT_SNAP_POST_MAX_SKEW_SECONDS = 300 as const;

export type ParseRequestError =
  | {
      type: "method_not_allowed";
      message: string;
    }
  | {
      type: "invalid_json";
      message: string;
    }
  | {
      type: "validation";
      issues: z.core.$ZodIssue[];
    }
  | {
      type: "replay";
      message: string;
    }
  | {
      type: "signature";
      message: string;
    }
  | {
      type: "origin_mismatch";
      message: string;
    }
  | {
      type: "fid_mismatch";
      message: string;
    }
  | {
      type: "target_mismatch";
      message: string;
    };

export type ParseRequestOptions = {
  /**
   * When true, skip {@link verifyJFSRequestBody} (signature checks).
   */
  skipJFSVerification?: boolean;

  /**
   * Maximum allowed absolute difference between the request timestamp and the
   * server clock, in seconds. Requests outside this window are rejected as
   * potential replays. Defaults to 300 (5 minutes) when not provided.
   */
  maxSkewSeconds?: number;

  /**
   * The public origin of this snap (for example `https://my-snap.example`).
   * Signed payloads must carry this exact value as `audience`. Set it from
   * trusted server configuration. When omitted, the origin of `request.url`
   * is used.
   */
  requestOrigin?: string;

  /**
   * When true and `requestOrigin` is not set, derive the expected origin from
   * the `X-Forwarded-Proto` and `X-Forwarded-Host` headers. Only enable this
   * behind a reverse proxy that overwrites those headers: a client can set
   * them to any value, which would let a request signed for another snap
   * pass the audience check. Defaults to false.
   */
  trustForwardedHeaders?: boolean;

  /**
   * Path prefix under which this snap is publicly served, when a proxy strips
   * it before the request reaches the server (for example `/snap` for
   * `SNAP_PUBLIC_BASE_URL=https://example.com/snap`). Used for the `target` check.
   */
  publicBasePath?: string;

  /**
   * When true, reject signed payloads that do not carry a `target`. When false
   * (default), `target` is checked only if the client sent one.
   */
  requireTarget?: boolean;

  /**
   * Single-use store for payload nonces. When set, signed payloads must carry
   * a `nonce`, and a nonce already seen for the same fid is rejected as a replay.
   */
  replayStore?: SnapReplayStore;
};

/**
 * Records payload nonces so each signed payload is accepted once.
 * `claim` returns true the first time a key is seen within `ttlSeconds`,
 * and false afterwards.
 */
export type SnapReplayStore = {
  claim(key: string, ttlSeconds: number): Promise<boolean> | boolean;
};

/**
 * In-memory {@link SnapReplayStore}. Only protects a single server process:
 * use a shared store (Redis, KV, a database) when running several instances.
 */
export function createMemoryReplayStore(): SnapReplayStore {
  const seen = new Map<string, number>();
  let nextSweep = 0;
  return {
    claim(key, ttlSeconds) {
      const now = Date.now();
      // Sweep expired entries at most once a second, not on every claim.
      if (now >= nextSweep) {
        for (const [k, expiresAt] of seen) {
          if (expiresAt <= now) seen.delete(k);
        }
        nextSweep = now + 1000;
      }
      const expiresAt = seen.get(key);
      if (expiresAt !== undefined && expiresAt > now) return false;
      seen.set(key, now + ttlSeconds * 1000);
      return true;
    },
  };
}

/**
 * Origin used for the `audience` check when no explicit origin is configured.
 * Forwarded headers are client-controlled, so they are read only on opt-in.
 */
export function originFromRequest(
  request: Request,
  { trustForwardedHeaders = false }: { trustForwardedHeaders?: boolean } = {}
): string {
  const url = new URL(request.url);
  if (!trustForwardedHeaders) return url.origin;
  const proto =
    firstHeaderValue(request.headers.get("x-forwarded-proto")) ??
    url.protocol.replace(":", "");
  const host =
    firstHeaderValue(request.headers.get("x-forwarded-host")) ?? url.host;
  return `${proto}://${host}`;
}

function firstHeaderValue(value: string | null): string | undefined {
  const first = value?.split(",")[0]?.trim();
  return first ? first : undefined;
}

export type ParseRequestResult =
  | { success: true; action: SnapAction }
  | { success: false; error: ParseRequestError };

/**
 * Parse and validate Farcaster snap requests:
 * - `GET`: returns `{ type: "get" }`, or optional viewer fields when `X-Snap-Payload`
 *   carries a JFS compact string whose decoded payload validates against {@link getPayloadSchema}.
 * - `POST`: the body must be a JFS envelope — either JSON `{ header, payload, signature }` or the same **compact** string form as GET (`BASE64URL(header).BASE64URL(payload).BASE64URL(signature)`), even if JFS verification is skipped.
 */
export async function parseRequest(
  request: Request,
  options: ParseRequestOptions = {}
): Promise<ParseRequestResult> {
  if (request.method === "GET") {
    return await parseGetRequest(request, options);
  }
  if (request.method === "POST") {
    return await parsePostRequest(request, options);
  }
  return {
    success: false,
    error: {
      type: "method_not_allowed",
      message: `expected GET or POST, received ${request.method}`,
    },
  };
}

async function parseGetRequest(
  request: Request,
  options: ParseRequestOptions
): Promise<ParseRequestResult> {
  const compactHeader = request.headers.get(SNAP_PAYLOAD_HEADER)?.trim();
  if (!compactHeader) {
    return { success: true, action: { type: ACTION_TYPE_GET } };
  }

  const result = await validateJfsPayload({
    jfsText: compactHeader,
    schema: getPayloadSchema,
    request,
    options,
    invalidJsonMessage: `${SNAP_PAYLOAD_HEADER} must be a valid JFS compact string`,
  });
  if (!result.ok) {
    return { success: false, error: result.error };
  }

  return {
    success: true,
    action: { type: ACTION_TYPE_GET, ...result.payload },
  };
}

async function parsePostRequest(
  request: Request,
  options: ParseRequestOptions
): Promise<ParseRequestResult> {
  const result = await validateJfsPayload<
    SnapPayload | SnapTransactionResultPayload
  >({
    jfsText: await request.text(),
    schema: (decodedPayload) =>
      isTransactionResultPayload(decodedPayload)
        ? transactionResultPayloadSchema
        : payloadSchema,
    request,
    options,
  });
  if (!result.ok) {
    return { success: false, error: result.error };
  }

  const payload = result.payload;
  if (payload.fid !== undefined && payload.fid !== payload.user.fid) {
    return {
      success: false,
      error: {
        type: "fid_mismatch",
        message: `fid "${payload.fid}" does not match user.fid "${payload.user.fid}"`,
      },
    };
  }

  if (isTransactionResultPayload(payload)) {
    return {
      success: true,
      action: payload,
    };
  }

  return {
    success: true,
    action: { type: ACTION_TYPE_POST, ...payload },
  };
}

function isTransactionResultPayload(
  payload: unknown
): payload is { type: typeof ACTION_TYPE_TRANSACTION_RESULT } {
  return (
    payload !== null &&
    typeof payload === "object" &&
    "type" in payload &&
    payload.type === ACTION_TYPE_TRANSACTION_RESULT
  );
}

/**
 * Shared pipeline for authenticated snap requests: parse the JFS envelope,
 * decode and schema-validate the payload, optionally verify the JFS signature
 * against an active hub signer (matching `user.fid`), then check timestamp
 * skew and that `audience` matches the request origin.
 *
 * Both GET (payload header) and POST (request body) feed into this.
 */
async function validateJfsPayload<
  T extends SnapPayload | SnapGetPayload | SnapTransactionResultPayload
>({
  jfsText,
  schema,
  request,
  options,
  invalidJsonMessage,
}: {
  jfsText: string;
  schema: z.ZodType | ((decodedPayload: unknown) => z.ZodType);
  request: Request;
  options: ParseRequestOptions;
  invalidJsonMessage?: string;
}): Promise<
  { ok: true; payload: T } | { ok: false; error: ParseRequestError }
> {
  const parsed = parseJfs(jfsText);
  if (!parsed.ok) {
    return {
      ok: false,
      error: {
        type: "invalid_json",
        message: invalidJsonMessage ?? parsed.error,
      },
    };
  }
  const jfs = parsed.jfs;

  const decodedPayload = decodePayload(jfs.payload);
  const selectedSchema =
    typeof schema === "function" ? schema(decodedPayload) : schema;
  const payloadParsed = selectedSchema.safeParse(decodedPayload);
  if (!payloadParsed.success) {
    return {
      ok: false,
      error: { type: "validation", issues: payloadParsed.error.issues },
    };
  }
  const payload = payloadParsed.data as T;

  if (!options.skipJFSVerification) {
    const verified = await verifyJFS(jfs);
    if (!verified.valid) {
      return {
        ok: false,
        error: { type: "signature", message: verified.error.message },
      };
    }
    if (verified.signingUserFid !== payload.user.fid) {
      return {
        ok: false,
        error: {
          type: "fid_mismatch",
          message: `JFS header fid "${verified.signingUserFid}" does not match user.fid "${payload.user.fid}"`,
        },
      };
    }
  }

  const maxSkew = options.maxSkewSeconds ?? DEFAULT_SNAP_POST_MAX_SKEW_SECONDS;
  const nowSec = Math.floor(Date.now() / 1000);
  if (Math.abs(nowSec - payload.timestamp) > maxSkew) {
    return {
      ok: false,
      error: {
        type: "replay",
        message: `timestamp outside allowed skew of ${maxSkew}s`,
      },
    };
  }

  // Audience validation: ensure the payload audience matches the server origin.
  let expectedOrigin = options.requestOrigin;
  if (expectedOrigin === undefined) {
    try {
      expectedOrigin = originFromRequest(request, {
        trustForwardedHeaders: options.trustForwardedHeaders,
      });
    } catch {
      return {
        ok: false,
        error: {
          type: "origin_mismatch",
          message: "could not determine the expected origin for audience check",
        },
      };
    }
  }

  if (payload.audience !== expectedOrigin) {
    return {
      ok: false,
      error: {
        type: "origin_mismatch",
        message: `payload audience "${payload.audience}" does not match expected origin "${expectedOrigin}"`,
      },
    };
  }

  const targetError = checkTarget(
    payload.target,
    request,
    expectedOrigin,
    options
  );
  if (targetError) {
    return {
      ok: false,
      error: { type: "target_mismatch", message: targetError },
    };
  }

  if (options.replayStore) {
    if (!payload.nonce) {
      return {
        ok: false,
        error: { type: "replay", message: "payload nonce is required" },
      };
    }
    const fresh = await options.replayStore.claim(
      `${payload.user.fid}:${payload.nonce}`,
      // Timestamps are accepted from now - maxSkew to now + maxSkew inclusive,
      // so the claim must outlive that whole window.
      maxSkew * 2 + 1
    );
    if (!fresh) {
      return {
        ok: false,
        error: { type: "replay", message: "payload nonce was already used" },
      };
    }
  }

  return { ok: true, payload };
}

function normalizePath(path: string): string {
  let end = path.length;
  while (end > 0 && path[end - 1] === "/") end--;
  return end === 0 ? "/" : path.slice(0, end);
}

function checkTarget(
  target: string | undefined,
  request: Request,
  expectedOrigin: string,
  options: ParseRequestOptions
): string | undefined {
  if (target === undefined) {
    return options.requireTarget ? "payload target is required" : undefined;
  }
  let targetUrl: URL;
  try {
    targetUrl = new URL(target);
  } catch {
    return `payload target "${target}" is not a valid URL`;
  }
  if (targetUrl.origin !== expectedOrigin) {
    return `payload target "${target}" does not match expected origin "${expectedOrigin}"`;
  }
  const requestPath = normalizePath(new URL(request.url).pathname);
  const prefix = options.publicBasePath
    ? normalizePath(options.publicBasePath)
    : "/";
  // Map the request to exactly one public path, so a payload signed for one
  // snap can't also match another snap mounted under the same prefix.
  let publicPath = requestPath;
  if (
    prefix !== "/" &&
    requestPath !== prefix &&
    !requestPath.startsWith(prefix + "/")
  ) {
    publicPath = normalizePath(
      prefix + (requestPath === "/" ? "" : requestPath)
    );
  }
  const targetPath = normalizePath(targetUrl.pathname);
  if (targetPath !== publicPath) {
    return `payload target path "${
      targetUrl.pathname
    }" does not match request path "${new URL(request.url).pathname}"`;
  }
  return undefined;
}
