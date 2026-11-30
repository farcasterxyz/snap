import { z } from "zod";
import type { Spec } from "@json-render/core";
import {
  EFFECT_VALUES,
  SUPPORTED_SPEC_VERSIONS,
  type SpecVersion,
} from "./constants";
import { DEFAULT_THEME_ACCENT, PALETTE_COLOR_VALUES } from "./colors";

// ─── Theme ─────────────────────────────────────────────

const themeAccentSchema = z.enum(PALETTE_COLOR_VALUES, {
  message: `accent must be a palette color: ${PALETTE_COLOR_VALUES.join(", ")}`,
});

const themeSchema = z
  .object({
    accent: themeAccentSchema.default(DEFAULT_THEME_ACCENT),
  })
  .strict();

// ─── Snap response ─────────────────────────────────────
// `ui` is a json-render Spec — validated by the catalog at runtime,
// typed here via the json-render Spec type.

export const snapResponseSchema = z
  .object({
    version: z.enum(SUPPORTED_SPEC_VERSIONS),
    theme: themeSchema.optional().default({ accent: DEFAULT_THEME_ACCENT }),
    effects: z.array(z.enum(EFFECT_VALUES)).optional(),
    ui: z.custom<Spec>(
      (val) =>
        val != null &&
        typeof val === "object" &&
        "root" in val &&
        "elements" in val,
      { message: "ui must be a json-render Spec with root and elements" },
    ),
  })
  .strict();

export type SnapResponse = z.infer<typeof snapResponseSchema>;

/**
 * Permissive element input type for snap handler authors.
 * Allows dynamic element construction without requiring exact UIElement types.
 */
export type SnapElementInput = {
  type: string;
  props?: Record<string, unknown>;
  children?: string[];
  on?: Record<string, unknown>;
  [key: string]: unknown;
};

/**
 * Permissive input type for the `ui` field in snap handler return values.
 * Accepts dynamically-built element maps (e.g. `Record<string, SnapElementInput>`)
 * without requiring exact UIElement types.
 */
export type SnapSpecInput = {
  root: string;
  elements: Record<string, SnapElementInput>;
  state?: Record<string, unknown>;
};

/**
 * Return type for snap handler functions.
 * Uses permissive input types so handlers can build elements dynamically
 * without type casts. Runtime validation via the Zod schema still catches invalid shapes.
 */
export type SnapHandlerResult = {
  version: SpecVersion;
  theme?: { accent?: z.input<typeof themeAccentSchema> };
  effects?: z.input<typeof snapResponseSchema>["effects"];
  ui: SnapSpecInput;
};

// ─── POST payload ──────────────────────────────────────

const postInputValueSchema = z.union([
  z.string(),
  z.number(),
  z.boolean(),
  z.array(z.string()),
]);

const standaloneSurfaceSchema = z.object({
  type: z.literal("standalone"),
});

const castSurfaceSchema = z.object({
  type: z.literal("cast"),
  cast: z.object({
    hash: z.string(),
    author: z.object({
      fid: z.number().int().nonnegative(),
    }),
  }),
});

const surfaceSchema = z.discriminatedUnion("type", [
  castSurfaceSchema,
  standaloneSurfaceSchema,
]);

const fidSchema = z.number().int().nonnegative();
const userSchema = z.object({ fid: fidSchema });

const basePayloadSchema = z
  .object({
    fid: fidSchema.optional(), // deprecated in favor of user.fid
    timestamp: z.number().int(),
    audience: z.string(),
    /** Full URL the client sent this request to. Binds the signature to one snap. */
    target: z.string().optional(),
    /** Random single-use value. Checked only when the server has a replay store. */
    nonce: z.string().min(1).max(128).optional(),
    user: userSchema,
    surface: surfaceSchema,
  })
  .strip();

const snapSendTransactionParamsSchema = z
  .object({
    chainId: z.string(),
    to: z.string(),
    data: z.string().optional(),
    value: z.string().optional(),
    gas: z.string().optional(),
    gasPrice: z.string().optional(),
    maxFeePerGas: z.string().optional(),
    maxPriorityFeePerGas: z.string().optional(),
  })
  .strict();

export type SnapSendTransactionParams = z.infer<
  typeof snapSendTransactionParamsSchema
>;

const snapTransactionSuccessSchema = z
  .object({
    success: z.literal(true),
    transactionHash: z.string(),
  })
  .strict();

const snapTransactionFailureSchema = z
  .object({
    success: z.literal(false),
    reason: z
      .enum(["rejected_by_user", "failed", "unknown"])
      .optional()
      .default("unknown"),
    message: z.string().optional(),
    code: z.union([z.string(), z.number()]).optional(),
    transactionHash: z.string().optional(),
  })
  .strict();

export const snapTransactionResultSchema = z.discriminatedUnion("success", [
  snapTransactionSuccessSchema,
  snapTransactionFailureSchema,
]);

export type SnapTransactionResult = z.infer<typeof snapTransactionResultSchema>;

export const payloadSchema = basePayloadSchema
  .extend({
    inputs: z.record(z.string(), postInputValueSchema).default({}),
  })
  .strip();

export type SnapPayload = z.infer<typeof payloadSchema>;

/** JFS payload shape for POST minus deprecated `fid`; used for GET auth via payload header. */
export const getPayloadSchema = payloadSchema.omit({ inputs: true, fid: true });

export type SnapGetPayload = z.infer<typeof getPayloadSchema>;

export const ACTION_TYPE_GET = "get" as const;
export const ACTION_TYPE_POST = "post" as const;
export const ACTION_TYPE_TRANSACTION_RESULT = "transaction_result" as const;

const snapGetActionSchema = z.object({
  type: z.literal(ACTION_TYPE_GET),
  user: userSchema.optional(),
  timestamp: z.number().int().optional(),
  audience: z.string().optional(),
  surface: surfaceSchema.optional(),
});

export type SnapGetAction = z.infer<typeof snapGetActionSchema>;

const snapPostActionSchema = payloadSchema.extend({
  type: z.literal(ACTION_TYPE_POST),
});

export type SnapPostAction = z.infer<typeof snapPostActionSchema>;

export const transactionResultPayloadSchema = basePayloadSchema
  .extend({
    type: z.literal(ACTION_TYPE_TRANSACTION_RESULT),
    transaction: z
      .object({
        request: snapSendTransactionParamsSchema,
        result: snapTransactionResultSchema,
      })
      .strict(),
  })
  .strip();

export type SnapTransactionResultPayload = z.infer<
  typeof transactionResultPayloadSchema
>;

export type SnapTransactionResultAction = SnapTransactionResultPayload;

export const snapActionSchema = z.discriminatedUnion("type", [
  snapGetActionSchema,
  snapPostActionSchema,
  transactionResultPayloadSchema,
]);

export type SnapAction = z.infer<typeof snapActionSchema>;

export type SnapContext = {
  action: SnapAction;
  request: Request;
};

export type SnapFunction = (ctx: SnapContext) => Promise<SnapHandlerResult>;
