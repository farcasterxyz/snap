import { describe, expect, it } from "vitest";
import {
  parseRequest,
  encodePayload,
  decodePayload,
  createMemoryReplayStore,
} from "../src/server";
import {
  compact,
  encodeHeader,
  encodePayload as jfsEncodePayload,
  encodeSignature,
} from "@farcaster/jfs";
import {
  ACTION_TYPE_TRANSACTION_RESULT,
  type SnapPayload,
  type SnapTransactionResultPayload,
} from "../src/schemas";
import { SNAP_PAYLOAD_HEADER } from "../src/constants";

describe("parseRequest", () => {
  const surfaceStandalone = { type: "standalone" as const };

  function postBody(overrides: Record<string, unknown> = {}) {
    const payload: SnapPayload = {
      fid: 42,
      inputs: { guess: "HELLO" },
      timestamp: Math.floor(Date.now() / 1000),
      audience: "https://example.com",
      user: { fid: 42 },
      surface: surfaceStandalone,
      ...overrides,
    };
    return {
      header: "dev",
      payload: encodePayload(payload),
      signature: "dev",
    };
  }

  function transactionResultBody(
    overrides: Partial<SnapTransactionResultPayload> = {}
  ) {
    const payload: SnapTransactionResultPayload = {
      type: ACTION_TYPE_TRANSACTION_RESULT,
      timestamp: Math.floor(Date.now() / 1000),
      audience: "https://example.com",
      user: { fid: 42 },
      surface: surfaceStandalone,
      transaction: {
        request: {
          chainId: "8453",
          to: "0x0000000000000000000000000000000000000001",
          data: "0x",
          value: "0x0",
        },
        result: {
          success: true,
          transactionHash: `0x${"12".repeat(32)}`,
        },
      },
      ...overrides,
    };
    return {
      header: "dev",
      payload: encodePayload(payload),
      signature: "dev",
    };
  }

  it("accepts GET as a first-page action", async () => {
    const res = await parseRequest(
      new Request("https://example.com/snap", { method: "GET" }),
      { skipJFSVerification: true }
    );
    expect(res).toEqual({ success: true, action: { type: "get" } });
  });

  /** Valid JFS compact string (all segments base64url); header/sig are syntactic only when skipping verification. */
  function getPayloadCompactString(payload: Record<string, unknown>) {
    const user = payload.user as { fid: number };
    const header = encodeHeader({
      fid: user.fid,
      type: "app_key",
      key: `0x${"ab".repeat(32)}`,
    });
    const payloadSeg = jfsEncodePayload(payload);
    const signature = encodeSignature(new Uint8Array(64));
    return compact({ header, payload: payloadSeg, signature });
  }

  it("parses payload header on GET when skipJFSVerification is true", async () => {
    const ts = Math.floor(Date.now() / 1000);
    const payload = {
      timestamp: ts,
      audience: "https://example.com",
      user: { fid: 7 },
      surface: surfaceStandalone,
    };
    const headerVal = getPayloadCompactString(payload);
    const res = await parseRequest(
      new Request("https://example.com/snap", {
        method: "GET",
        headers: { [SNAP_PAYLOAD_HEADER]: headerVal },
      }),
      { skipJFSVerification: true, requestOrigin: "https://example.com" }
    );
    expect(res).toEqual({
      success: true,
      action: {
        type: "get",
        user: { fid: 7 },
        timestamp: ts,
        audience: "https://example.com",
        surface: surfaceStandalone,
      },
    });
  });

  it("GET with invalid payload header shape returns validation error", async () => {
    const header = encodeHeader({
      fid: 1,
      type: "app_key",
      key: `0x${"ab".repeat(32)}`,
    });
    const payloadSeg = jfsEncodePayload({ foo: "not-a-snap-payload" });
    const signature = encodeSignature(new Uint8Array(64));
    const headerVal = compact({ header, payload: payloadSeg, signature });
    const res = await parseRequest(
      new Request("https://example.com/snap", {
        method: "GET",
        headers: { [SNAP_PAYLOAD_HEADER]: headerVal },
      }),
      { skipJFSVerification: true }
    );
    expect(res.success).toBe(false);
    if (!res.success) expect(res.error.type).toBe("validation");
  });

  it("accepts JFS compact string POST body when skipJFSVerification is true", async () => {
    const body = postBody();
    const compact = `${body.header}.${body.payload}.${body.signature}`;
    const payload = decodePayload<SnapPayload>(body.payload);
    const res = await parseRequest(
      new Request("https://example.com/snap", {
        method: "POST",
        headers: { "Content-Type": "text/plain" },
        body: compact,
      }),
      { skipJFSVerification: true }
    );
    expect(res).toEqual({
      success: true,
      action: {
        type: "post",
        fid: 42,
        inputs: { guess: "HELLO" },
        timestamp: payload.timestamp,
        audience: "https://example.com",
        user: { fid: 42 },
        surface: surfaceStandalone,
      },
    });
  });

  it("accepts JFS-shaped POST even when skipJFSVerification is true", async () => {
    const body = postBody();
    const payload = decodePayload<SnapPayload>(body.payload);
    const res = await parseRequest(
      new Request("https://example.com/snap", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      }),
      { skipJFSVerification: true }
    );
    expect(res).toEqual({
      success: true,
      action: {
        type: "post",
        fid: 42,
        inputs: { guess: "HELLO" },
        timestamp: payload.timestamp,
        audience: "https://example.com",
        user: { fid: 42 },
        surface: surfaceStandalone,
      },
    });
  });

  it("accepts transaction result callback payloads", async () => {
    const body = transactionResultBody();
    const payload = decodePayload<SnapTransactionResultPayload>(body.payload);
    const res = await parseRequest(
      new Request("https://example.com/snap", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      }),
      { skipJFSVerification: true }
    );
    expect(res).toEqual({
      success: true,
      action: payload,
    });
  });

  it("rejects malformed transaction result callback payloads", async () => {
    const body = transactionResultBody({
      transaction: {
        request: {
          chainId: "8453",
          to: "0x0000000000000000000000000000000000000001",
        },
        result: {
          success: true,
        },
      } as SnapTransactionResultPayload["transaction"],
    });
    const res = await parseRequest(
      new Request("https://example.com/snap", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      }),
      { skipJFSVerification: true }
    );
    expect(res.success).toBe(false);
    if (!res.success) expect(res.error.type).toBe("validation");
  });

  it("does not accept bare JSON POST payload even when skipJFSVerification is true", async () => {
    const payload: SnapPayload = {
      fid: 42,
      inputs: { guess: "HELLO" },
      timestamp: Math.floor(Date.now() / 1000),
      audience: "https://example.com",
      user: { fid: 42 },
      surface: surfaceStandalone,
    };
    const res = await parseRequest(
      new Request("https://example.com/snap", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      }),
      { skipJFSVerification: true }
    );
    expect(res.success).toBe(false);
    if (!res.success) expect(res.error.type).toBe("invalid_json");
  });

  it("fails when bypass JSON is invalid", async () => {
    const res = await parseRequest(
      new Request("https://example.com/snap", {
        method: "POST",
        body: "not-json",
      }),
      { skipJFSVerification: true }
    );
    expect(res.success).toBe(false);
    if (!res.success) expect(res.error.type).toBe("invalid_json");
  });

  it("fails replay when timestamp is stale (bypass)", async () => {
    const res = await parseRequest(
      new Request("https://example.com/snap", {
        method: "POST",
        body: JSON.stringify(
          postBody({
            timestamp: Math.floor(Date.now() / 1000) - 400,
          })
        ),
      }),
      { skipJFSVerification: true }
    );
    expect(res.success).toBe(false);
    if (!res.success) expect(res.error.type).toBe("replay");
  });

  it("fails JFS verification when body is not valid JFS (no bypass)", async () => {
    const res = await parseRequest(
      new Request("https://example.com/snap", {
        method: "POST",
        body: JSON.stringify(postBody()),
      }),
      { skipJFSVerification: false }
    );
    expect(res.success).toBe(false);
    if (!res.success) expect(res.error.type).toBe("signature");
  });

  it("fails when payload audience does not match request origin", async () => {
    const res = await parseRequest(
      new Request("https://example.com/snap", {
        method: "POST",
        body: JSON.stringify(postBody({ audience: "https://evil.com" })),
      }),
      { skipJFSVerification: true }
    );
    expect(res.success).toBe(false);
    if (!res.success) {
      expect(res.error.type).toBe("origin_mismatch");
      if (res.error.type === "origin_mismatch") {
        expect(res.error.message).toContain("https://evil.com");
        expect(res.error.message).toContain("https://example.com");
      }
    }
  });

  it("strips legacy button_index from payload (backward compat)", async () => {
    const body = postBody({ button_index: 0 });
    const res = await parseRequest(
      new Request("https://example.com/snap", {
        method: "POST",
        body: JSON.stringify(body),
      }),
      { skipJFSVerification: true }
    );
    expect(res.success).toBe(true);
    if (res.success) {
      expect(res.action.type).toBe("post");
      expect("button_index" in res.action).toBe(false);
    }
  });

  it("accepts POST when payload audience matches request origin", async () => {
    const res = await parseRequest(
      new Request("https://example.com/snap", {
        method: "POST",
        body: JSON.stringify(postBody({ audience: "https://example.com" })),
      }),
      { skipJFSVerification: true }
    );
    expect(res.success).toBe(true);
  });

  it("accepts cast surface on POST payload", async () => {
    const res = await parseRequest(
      new Request("https://example.com/snap", {
        method: "POST",
        body: JSON.stringify(
          postBody({
            surface: {
              type: "cast",
              cast: {
                hash: "0xabc",
                author: { fid: 99 },
              },
            },
          })
        ),
      }),
      { skipJFSVerification: true }
    );
    expect(res.success).toBe(true);
    if (res.success && res.action.type === "post") {
      expect(res.action.surface).toEqual({
        type: "cast",
        cast: {
          hash: "0xabc",
          author: { fid: 99 },
        },
      });
    }
  });
});

describe("parseRequest audience origin derivation", () => {
  function postBody(audience: string) {
    return JSON.stringify({
      header: "dev",
      payload: jfsEncodePayload({
        fid: 1,
        inputs: {},
        timestamp: Math.floor(Date.now() / 1000),
        audience,
        user: { fid: 1 },
        surface: { type: "standalone" },
      }),
      signature: "dev",
    });
  }

  it("ignores X-Forwarded-Host by default (no cross-snap replay)", async () => {
    const res = await parseRequest(
      new Request("https://victim.example/", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-forwarded-host": "attacker.example",
          "x-forwarded-proto": "https",
        },
        body: postBody("https://attacker.example"),
      }),
      { skipJFSVerification: true }
    );
    expect(res.success).toBe(false);
    if (!res.success) expect(res.error.type).toBe("origin_mismatch");
  });

  it("accepts audience matching the request URL origin", async () => {
    const res = await parseRequest(
      new Request("https://victim.example/", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: postBody("https://victim.example"),
      }),
      { skipJFSVerification: true }
    );
    expect(res.success).toBe(true);
  });

  it("uses X-Forwarded-* when trustForwardedHeaders is true", async () => {
    const res = await parseRequest(
      new Request("http://internal:3000/", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-forwarded-host": "public.example",
          "x-forwarded-proto": "https",
        },
        body: postBody("https://public.example"),
      }),
      { skipJFSVerification: true, trustForwardedHeaders: true }
    );
    expect(res.success).toBe(true);
  });
});

describe("parseRequest target binding and nonce replay", () => {
  function body(
    extra: Record<string, unknown>,
    audience = "https://host.example"
  ) {
    return JSON.stringify({
      header: "dev",
      payload: jfsEncodePayload({
        fid: 1,
        inputs: {},
        timestamp: Math.floor(Date.now() / 1000),
        audience,
        user: { fid: 1 },
        surface: { type: "standalone" },
        ...extra,
      }),
      signature: "dev",
    });
  }
  const post = (url: string, b: string) =>
    new Request(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: b,
    });

  it("accepts a target matching the request URL", async () => {
    const res = await parseRequest(
      post(
        "https://host.example/snap-b/",
        body({ target: "https://host.example/snap-b/" })
      ),
      { skipJFSVerification: true }
    );
    expect(res.success).toBe(true);
  });

  it("rejects a payload signed for another snap on the same host", async () => {
    const res = await parseRequest(
      post(
        "https://host.example/snap-b/",
        body({ target: "https://host.example/snap-a/" })
      ),
      { skipJFSVerification: true }
    );
    expect(res.success).toBe(false);
    if (!res.success) expect(res.error.type).toBe("target_mismatch");
  });

  it("rejects a target on another origin", async () => {
    const res = await parseRequest(
      post("https://host.example/", body({ target: "https://other.example/" })),
      { skipJFSVerification: true }
    );
    expect(res.success).toBe(false);
    if (!res.success) expect(res.error.type).toBe("target_mismatch");
  });

  it("ignores query strings and trailing slashes in target", async () => {
    const res = await parseRequest(
      post(
        "https://host.example/a?x=1",
        body({ target: "https://host.example/a/?page=2" })
      ),
      { skipJFSVerification: true }
    );
    expect(res.success).toBe(true);
  });

  it("accepts a target under publicBasePath when a proxy strips the prefix", async () => {
    const res = await parseRequest(
      post("http://internal/", body({ target: "https://host.example/snap" })),
      {
        skipJFSVerification: true,
        requestOrigin: "https://host.example",
        publicBasePath: "/snap",
      }
    );
    expect(res.success).toBe(true);
  });

  it("maps publicBasePath to one public path so snaps under it stay separate", async () => {
    const opts = {
      skipJFSVerification: true,
      requestOrigin: "https://host.example",
      publicBasePath: "/snap-b",
    };
    // Signed for the root snap, replayed at /snap-b: must fail.
    const root = await parseRequest(
      post(
        "https://host.example/snap-b",
        body({ target: "https://host.example/" })
      ),
      opts
    );
    expect(root.success).toBe(false);
    if (!root.success) expect(root.error.type).toBe("target_mismatch");
    // Prefix not stripped by the proxy: the request path is already public.
    const kept = await parseRequest(
      post(
        "https://host.example/snap-b",
        body({ target: "https://host.example/snap-b" })
      ),
      opts
    );
    expect(kept.success).toBe(true);
    // Prefix stripped: internal / maps to /snap-b only.
    const stripped = await parseRequest(
      post("http://internal/", body({ target: "https://host.example/" })),
      opts
    );
    expect(stripped.success).toBe(false);
  });

  it("allows a missing target by default and rejects it with requireTarget", async () => {
    const ok = await parseRequest(post("https://host.example/", body({})), {
      skipJFSVerification: true,
    });
    expect(ok.success).toBe(true);
    const res = await parseRequest(post("https://host.example/", body({})), {
      skipJFSVerification: true,
      requireTarget: true,
    });
    expect(res.success).toBe(false);
    if (!res.success) expect(res.error.type).toBe("target_mismatch");
  });

  it("checks target on signed GET payloads too", async () => {
    const payload = jfsEncodePayload({
      timestamp: Math.floor(Date.now() / 1000),
      audience: "https://host.example",
      target: "https://host.example/snap-a",
      user: { fid: 1 },
      surface: { type: "standalone" },
    });
    const res = await parseRequest(
      new Request("https://host.example/snap-b", {
        method: "GET",
        headers: { [SNAP_PAYLOAD_HEADER]: `dev.${payload}.dev` },
      }),
      { skipJFSVerification: true }
    );
    expect(res.success).toBe(false);
    if (!res.success) expect(res.error.type).toBe("target_mismatch");
  });

  it("accepts a nonce once and rejects reuse when a replay store is set", async () => {
    const replayStore = createMemoryReplayStore();
    const b = body({ nonce: "abc123" });
    const first = await parseRequest(post("https://host.example/", b), {
      skipJFSVerification: true,
      replayStore,
    });
    expect(first.success).toBe(true);
    const second = await parseRequest(post("https://host.example/", b), {
      skipJFSVerification: true,
      replayStore,
    });
    expect(second.success).toBe(false);
    if (!second.success) expect(second.error.type).toBe("replay");
  });

  it("accepts exactly one of two simultaneous claims of the same nonce", async () => {
    const replayStore = createMemoryReplayStore();
    const b = body({ nonce: "same" });
    const opts = { skipJFSVerification: true, replayStore };
    const results = await Promise.all([
      parseRequest(post("https://host.example/", b), opts),
      parseRequest(post("https://host.example/", b), opts),
    ]);
    expect(results.filter((r) => r.success)).toHaveLength(1);
    const failed = results.find((r) => !r.success);
    if (failed && !failed.success) expect(failed.error.type).toBe("replay");
  });

  it("holds a claimed nonce for the full accepted timestamp window", async () => {
    const ttls: number[] = [];
    const replayStore = {
      claim: (_key: string, ttl: number) => {
        ttls.push(ttl);
        return true;
      },
    };
    await parseRequest(post("https://host.example/", body({ nonce: "n1" })), {
      skipJFSVerification: true,
      replayStore,
    });
    expect(ttls).toEqual([601]);
  });

  it("requires a nonce when a replay store is set", async () => {
    const res = await parseRequest(post("https://host.example/", body({})), {
      skipJFSVerification: true,
      replayStore: createMemoryReplayStore(),
    });
    expect(res.success).toBe(false);
    if (!res.success) expect(res.error.type).toBe("replay");
  });

  it("ignores nonce when no replay store is set", async () => {
    const b = body({ nonce: "abc123" });
    for (let i = 0; i < 2; i++) {
      const res = await parseRequest(post("https://host.example/", b), {
        skipJFSVerification: true,
      });
      expect(res.success).toBe(true);
    }
  });
});
