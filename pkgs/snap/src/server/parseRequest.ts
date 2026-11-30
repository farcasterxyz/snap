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
};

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

  return { ok: true, payload };
}
