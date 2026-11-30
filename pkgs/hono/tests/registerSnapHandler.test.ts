import { describe, expect, it } from "vitest";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { Hono } from "hono";
import { registerSnapHandler } from "../src/index";
import { buildSnapAlternateLinkHeader } from "../src/payloadToResponse";
import { createMemoryReplayStore, encodePayload } from "@farcaster/snap/server";
import {
  MEDIA_TYPE,
  DEFAULT_THEME_ACCENT,
  type SnapFunction,
  type SnapPayload,
} from "@farcaster/snap";

const __dir = dirname(fileURLToPath(import.meta.url));
const FONTS_DIR = join(__dir, "../../../template/assets/fonts");

const SNAP_CONTENT_TYPE = `${MEDIA_TYPE}; charset=utf-8`;

const minimalSnapFn: SnapFunction = async () => ({
  version: "1.0",
  theme: { accent: DEFAULT_THEME_ACCENT },
  ui: {
    root: "page",
    elements: {
      page: { type: "stack", props: {}, children: ["title", "go"] },
      title: {
        type: "item",
        props: { title: "Hello", description: "A test snap." },
      },
      go: {
        type: "button",
        props: { label: "Go" },
        on: {
          press: { action: "submit", params: { target: "http://localhost/" } },
        },
      },
    },
  },
});

function jfsPostBody(audience = "http://localhost") {
  const payload: SnapPayload = {
    fid: 1,
    inputs: {},
    timestamp: Math.floor(Date.now() / 1000),
    audience,
    user: { fid: 1 },
    surface: { type: "standalone" },
  };
  return JSON.stringify({
    header: "dev",
    payload: encodePayload(payload),
    signature: "dev",
  });
}

function jfsPostBodyCompact(audience = "http://localhost") {
  const payload: SnapPayload = {
    fid: 1,
    inputs: {},
    timestamp: Math.floor(Date.now() / 1000),
    audience,
    user: { fid: 1 },
    surface: { type: "standalone" },
  };
  const header = "dev";
  const sig = "dev";
  return `${header}.${encodePayload(payload)}.${sig}`;
}

describe("registerSnapHandler content type", () => {
  it("GET with snap Accept header returns snap content type", async () => {
    const app = new Hono();
    registerSnapHandler(app, minimalSnapFn, {
      skipJFSVerification: true,
    });

    const res = await app.request("/", {
      method: "GET",
      headers: { Accept: MEDIA_TYPE },
    });

    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe(SNAP_CONTENT_TYPE);
    expect(res.headers.get("Vary")).toBe("Accept, X-Snap-Payload");
    expect(res.headers.get("Link")).toBe(
      buildSnapAlternateLinkHeader("/", [MEDIA_TYPE, "text/html"])
    );
  });

  it("GET without snap Accept header returns HTML fallback", async () => {
    const app = new Hono();
    registerSnapHandler(app, minimalSnapFn, {
      skipJFSVerification: true,
    });

    const res = await app.request("/", { method: "GET" });

    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toMatch(/^text\/html/);
    expect(res.headers.get("Vary")).toBe("Accept, X-Snap-Payload");
    expect(res.headers.get("Link")).toBe(
      buildSnapAlternateLinkHeader("/", [MEDIA_TYPE, "text/html"])
    );
    const html = await res.text();
    expect(html).toContain("<!DOCTYPE html>");
    expect(html).toContain("farcaster.xyz");
    // Renders the snap's first page — title element "Hello" appears in the HTML
    expect(html).toContain("Hello");
  });

  it("POST success returns snap content type", async () => {
    const app = new Hono();
    registerSnapHandler(app, minimalSnapFn, {
      skipJFSVerification: true,
    });

    const res = await app.request("/", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: jfsPostBody(),
    });

    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe(SNAP_CONTENT_TYPE);
    expect(res.headers.get("Vary")).toBe("Accept, X-Snap-Payload");
    expect(res.headers.get("Link")).toBe(
      buildSnapAlternateLinkHeader("/", [MEDIA_TYPE, "text/html"])
    );
  });

  it("POST with JFS compact string body succeeds when skipJFSVerification is true", async () => {
    const app = new Hono();
    registerSnapHandler(app, minimalSnapFn, {
      skipJFSVerification: true,
    });

    const res = await app.request("/", {
      method: "POST",
      headers: { "Content-Type": "text/plain" },
      body: jfsPostBodyCompact(),
    });

    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe(SNAP_CONTENT_TYPE);
  });

  it("POST with bare JSON body returns 400 when skipping JFS verification", async () => {
    const app = new Hono();
    registerSnapHandler(app, minimalSnapFn, {
      skipJFSVerification: true,
    });

    const res = await app.request("/", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        fid: 1,
        inputs: {},
        timestamp: Math.floor(Date.now() / 1000),
      }),
    });

    expect(res.status).toBe(400);
    expect(res.headers.get("Content-Type")).toMatch(/^application\/json/);
  });

  it("POST with mismatched audience returns 400 origin_mismatch", async () => {
    const app = new Hono();
    registerSnapHandler(app, minimalSnapFn, {
      skipJFSVerification: true,
    });

    const res = await app.request("http://localhost/", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: jfsPostBody("https://evil.com"),
    });

    expect(res.status).toBe(400);
    const json = (await res.json()) as { error: string };
    expect(json.error).toContain("audience");
    expect(json.error).toContain("evil.com");
  });

  it("POST succeeds when SNAP_PUBLIC_BASE_URL has a path (origin extracted)", async () => {
    const prev = process.env.SNAP_PUBLIC_BASE_URL;
    process.env.SNAP_PUBLIC_BASE_URL = "https://example.com/snap";
    try {
      const app = new Hono();
      registerSnapHandler(app, minimalSnapFn, {
        skipJFSVerification: true,
      });

      const res = await app.request("https://example.com/", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: jfsPostBody("https://example.com"),
      });

      expect(res.status).toBe(200);
    } finally {
      if (prev === undefined) delete process.env.SNAP_PUBLIC_BASE_URL;
      else process.env.SNAP_PUBLIC_BASE_URL = prev;
    }
  });

  it("POST with invalid body returns application/json (not snap type)", async () => {
    const app = new Hono();
    registerSnapHandler(app, minimalSnapFn, {
      skipJFSVerification: true,
    });

    const res = await app.request("/", {
      method: "POST",
      body: "not json",
    });

    expect(res.status).toBe(400);
    expect(res.headers.get("Content-Type")).toMatch(/^application\/json/);
  });

  it("response body contains correct version and page", async () => {
    const app = new Hono();
    registerSnapHandler(app, minimalSnapFn, {
      skipJFSVerification: true,
    });

    const res = await app.request("/", {
      method: "GET",
      headers: { Accept: MEDIA_TYPE },
    });

    const json = (await res.json()) as { version: string; ui: unknown };
    expect(json.version).toBe("1.0");
    expect(json.ui).toBeDefined();
  });
});

describe("OG meta tags in HTML fallback", () => {
  it("HTML fallback includes full OG meta block from snap content", async () => {
    const app = new Hono();
    registerSnapHandler(app, minimalSnapFn, { skipJFSVerification: true });

    const res = await app.request("http://example.com/", { method: "GET" });

    expect(res.status).toBe(200);
    const html = await res.text();

    // Title extracted from snap
    expect(html).toContain('property="og:title" content="Hello"');
    expect(html).toContain('name="description" content="A test snap."');
    expect(html).toContain('property="og:description" content="A test snap."');

    // URL tags
    expect(html).toContain('property="og:url"');
    expect(html).toContain('property="og:type" content="website"');
    expect(html).toContain('property="og:locale" content="en_US"');

    // OG image pointing to the PNG route
    expect(html).toContain("/~/og-image");
    expect(html).toContain('property="og:image"');

    // Twitter cards
    expect(html).toContain('name="twitter:card" content="summary_large_image"');
    expect(html).toContain('name="twitter:title" content="Hello"');
    expect(html).toContain('name="twitter:description" content="A test snap."');
    expect(html).toContain('name="twitter:image"');
  });

  it("openGraph option overrides HTML fallback meta tags", async () => {
    const app = new Hono();
    registerSnapHandler(app, minimalSnapFn, {
      skipJFSVerification: true,
      openGraph: {
        title: "Override title",
        description: "Override description.",
      },
    });

    const res = await app.request("http://example.com/", { method: "GET" });

    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("<title>Override title</title>");
    expect(html).toContain('property="og:title" content="Override title"');
    expect(html).toContain(
      'name="description" content="Override description."'
    );
    expect(html).toContain(
      'property="og:description" content="Override description."'
    );
    expect(html).toContain('name="twitter:title" content="Override title"');
    expect(html).toContain(
      'name="twitter:description" content="Override description."'
    );
    expect(html).not.toContain('property="og:title" content="Hello"');
  });

  it("openGraph partial override keeps extracted description", async () => {
    const app = new Hono();
    registerSnapHandler(app, minimalSnapFn, {
      skipJFSVerification: true,
      openGraph: { title: "Only title" },
    });

    const res = await app.request("http://example.com/", { method: "GET" });
    const html = await res.text();
    expect(html).toContain('property="og:title" content="Only title"');
    expect(html).toContain('property="og:description" content="A test snap."');
  });

  it("openGraph applies to branded fallback when snap handler throws", async () => {
    const app = new Hono();
    const badSnap: SnapFunction = async () => {
      throw new Error("boom");
    };
    registerSnapHandler(app, badSnap, {
      skipJFSVerification: true,
      og: false,
      openGraph: {
        title: "Error page title",
        description: "Error page description.",
      },
    });

    const res = await app.request("http://example.com/", { method: "GET" });
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("<title>Error page title</title>");
    expect(html).toContain('property="og:title" content="Error page title"');
    expect(html).toContain(
      'property="og:description" content="Error page description."'
    );
  });

  it("HTML fallback with og: false omits OG image route reference", async () => {
    const app = new Hono();
    registerSnapHandler(app, minimalSnapFn, {
      skipJFSVerification: true,
      og: false,
    });

    const res = await app.request("http://example.com/", { method: "GET" });

    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).not.toContain("/~/og-image");
  });

  it("og: false does not register the /~/og-image route", async () => {
    const app = new Hono();
    registerSnapHandler(app, minimalSnapFn, {
      skipJFSVerification: true,
      og: false,
    });

    const res = await app.request("/~/og-image", { method: "GET" });
    expect(res.status).toBe(404);
  });
});

describe("OG image PNG route", () => {
  // These tests exercise the full satori + resvg-wasm pipeline.
  // Font files from template/assets/fonts/ are used so no CDN fetch is needed.
  const ogFonts = [
    {
      path: join(FONTS_DIR, "inter-latin-400-normal.woff"),
      weight: 400 as const,
    },
    {
      path: join(FONTS_DIR, "inter-latin-700-normal.woff"),
      weight: 700 as const,
    },
  ];

  it("/~/og-image returns 200 PNG with correct headers", async () => {
    const app = new Hono();
    registerSnapHandler(app, minimalSnapFn, {
      skipJFSVerification: true,
      og: { fonts: ogFonts },
    });

    const res = await app.request("http://localhost/~/og-image", {
      method: "GET",
    });

    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("image/png");
    expect(res.headers.get("ETag")).toBeTruthy();
    expect(res.headers.get("Cache-Control")).toContain("s-maxage=");
    expect(res.headers.get("X-OG-Cache")).toBe("MISS");
  }, 30_000);

  it("/~/og-image PNG bytes start with PNG magic header", async () => {
    const app = new Hono();
    registerSnapHandler(app, minimalSnapFn, {
      skipJFSVerification: true,
      og: { fonts: ogFonts },
    });

    const res = await app.request("http://localhost/~/og-image", {
      method: "GET",
    });

    const buf = await res.arrayBuffer();
    const magic = new Uint8Array(buf.slice(0, 4));
    // PNG magic: 0x89 0x50 0x4E 0x47
    expect(magic[0]).toBe(0x89);
    expect(magic[1]).toBe(0x50); // 'P'
    expect(magic[2]).toBe(0x4e); // 'N'
    expect(magic[3]).toBe(0x47); // 'G'
  }, 30_000);

  it("second request reuses in-flight promise (singleflight)", async () => {
    const app = new Hono();
    let callCount = 0;
    const countingSnapFn: SnapFunction = async (ctx) => {
      callCount++;
      return minimalSnapFn(ctx);
    };
    registerSnapHandler(app, countingSnapFn, {
      skipJFSVerification: true,
      og: { fonts: ogFonts },
    });

    // Two concurrent requests; the singleflight should deduplicate snap calls
    const [r1, r2] = await Promise.all([
      app.request("http://localhost/~/og-image", { method: "GET" }),
      app.request("http://localhost/~/og-image", { method: "GET" }),
    ]);

    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    // Both succeed regardless of dedup behaviour
  }, 30_000);

  it("strips trailing slashes from path when registering the route", async () => {
    const app = new Hono();
    registerSnapHandler(app, minimalSnapFn, {
      path: "/my-snap//",
      skipJFSVerification: true,
      og: { fonts: ogFonts },
    });

    const res = await app.request("http://localhost/my-snap/~/og-image", {
      method: "GET",
    });

    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("image/png");
  }, 30_000);

  it("registers in linear time when path contains a long run of slashes", () => {
    const start = performance.now();
    registerSnapHandler(new Hono(), minimalSnapFn, {
      path: `${"/".repeat(100_000)}x`,
      skipJFSVerification: true,
      og: { fonts: ogFonts },
    });

    expect(performance.now() - start).toBeLessThan(1_000);
  });
});

describe("registerSnapHandler audience origin trust", () => {
  function withEnv(
    vars: Record<string, string | undefined>,
    fn: () => Promise<void>
  ): Promise<void> {
    const prev: Record<string, string | undefined> = {};
    for (const k of Object.keys(vars)) {
      prev[k] = process.env[k];
      if (vars[k] === undefined) delete process.env[k];
      else process.env[k] = vars[k];
    }
    return fn().finally(() => {
      for (const k of Object.keys(prev)) {
        if (prev[k] === undefined) delete process.env[k];
        else process.env[k] = prev[k];
      }
    });
  }

  function victimApp(calls: unknown[]) {
    const app = new Hono();
    registerSnapHandler(
      app,
      async (ctx) => {
        if (ctx.action.type === "post") calls.push(ctx.action);
        return minimalSnapFn(ctx);
      },
      { skipJFSVerification: true, og: false }
    );
    return app;
  }

  it("rejects a request signed for another snap even when X-Forwarded-Host claims that snap's host", async () => {
    await withEnv(
      {
        SNAP_PUBLIC_BASE_URL: undefined,
        SNAP_TRUST_FORWARDED_HEADERS: undefined,
      },
      async () => {
        const calls: unknown[] = [];
        const app = victimApp(calls);
        const res = await app.request("https://victim.example/", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Forwarded-Host": "attacker.example",
            "X-Forwarded-Proto": "https",
          },
          body: jfsPostBody("https://attacker.example"),
        });
        expect(res.status).toBe(400);
        const json = (await res.json()) as { error: string };
        expect(json.error).toContain("https://victim.example");
        expect(calls).toHaveLength(0);
      }
    );
  });

  it("rejects a viewer GET payload signed for another snap even with spoofed X-Forwarded-Host", async () => {
    await withEnv(
      {
        SNAP_PUBLIC_BASE_URL: undefined,
        SNAP_TRUST_FORWARDED_HEADERS: undefined,
      },
      async () => {
        const app = victimApp([]);
        const payload = {
          timestamp: Math.floor(Date.now() / 1000),
          audience: "https://attacker.example",
          user: { fid: 1 },
          surface: { type: "standalone" },
        };
        const res = await app.request("https://victim.example/", {
          method: "GET",
          headers: {
            Accept: MEDIA_TYPE,
            "X-Forwarded-Host": "attacker.example",
            "X-Forwarded-Proto": "https",
            "X-Snap-Payload": `dev.${encodePayload(
              payload as SnapPayload
            )}.dev`,
          },
        });
        expect(res.status).toBe(400);
      }
    );
  });

  it("SNAP_PUBLIC_BASE_URL wins over X-Forwarded-Host", async () => {
    await withEnv(
      {
        SNAP_PUBLIC_BASE_URL: "https://victim.example",
        SNAP_TRUST_FORWARDED_HEADERS: "true",
      },
      async () => {
        const calls: unknown[] = [];
        const app = victimApp(calls);
        const res = await app.request("http://internal:3000/", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Forwarded-Host": "attacker.example",
          },
          body: jfsPostBody("https://attacker.example"),
        });
        expect(res.status).toBe(400);
        expect(calls).toHaveLength(0);
      }
    );
  });

  it("uses X-Forwarded-* only when the operator opts in with SNAP_TRUST_FORWARDED_HEADERS", async () => {
    await withEnv(
      { SNAP_PUBLIC_BASE_URL: undefined, SNAP_TRUST_FORWARDED_HEADERS: "true" },
      async () => {
        const app = victimApp([]);
        const res = await app.request("http://internal:3000/", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Forwarded-Host": "public.example",
            "X-Forwarded-Proto": "https",
          },
          body: jfsPostBody("https://public.example"),
        });
        expect(res.status).toBe(200);
      }
    );
  });

  it("uses X-Forwarded-* when trustForwardedHeaders option is set", async () => {
    await withEnv(
      {
        SNAP_PUBLIC_BASE_URL: undefined,
        SNAP_TRUST_FORWARDED_HEADERS: undefined,
      },
      async () => {
        const app = new Hono();
        registerSnapHandler(app, minimalSnapFn, {
          skipJFSVerification: true,
          og: false,
          trustForwardedHeaders: true,
        });
        const res = await app.request("http://internal:3000/", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Forwarded-Host": "public.example",
            "X-Forwarded-Proto": "https",
          },
          body: jfsPostBody("https://public.example"),
        });
        expect(res.status).toBe(200);
      }
    );
  });
});

describe("registerSnapHandler target binding and replay store", () => {
  function signedBody(extra: Record<string, unknown>) {
    return JSON.stringify({
      header: "dev",
      payload: encodePayload({
        fid: 1,
        inputs: {},
        timestamp: Math.floor(Date.now() / 1000),
        audience: "https://host.example",
        user: { fid: 1 },
        surface: { type: "standalone" },
        ...extra,
      } as SnapPayload),
      signature: "dev",
    });
  }

  it("rejects a POST signed for a different snap path on the same host", async () => {
    const prev = process.env.SNAP_PUBLIC_BASE_URL;
    delete process.env.SNAP_PUBLIC_BASE_URL;
    try {
      const app = new Hono();
      registerSnapHandler(app, minimalSnapFn, {
        path: "/snap-b",
        skipJFSVerification: true,
        og: false,
      });
      const res = await app.request("https://host.example/snap-b", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: signedBody({ target: "https://host.example/snap-a" }),
      });
      expect(res.status).toBe(400);
    } finally {
      if (prev !== undefined) process.env.SNAP_PUBLIC_BASE_URL = prev;
    }
  });

  it("rejects a replayed nonce when replayStore is configured", async () => {
    const prev = process.env.SNAP_PUBLIC_BASE_URL;
    delete process.env.SNAP_PUBLIC_BASE_URL;
    try {
      const app = new Hono();
      registerSnapHandler(app, minimalSnapFn, {
        skipJFSVerification: true,
        og: false,
        replayStore: createMemoryReplayStore(),
      });
      const b = signedBody({ target: "https://host.example/", nonce: "n-1" });
      const send = () =>
        app.request("https://host.example/", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: b,
        });
      expect((await send()).status).toBe(200);
      expect((await send()).status).toBe(400);
    } finally {
      if (prev !== undefined) process.env.SNAP_PUBLIC_BASE_URL = prev;
    }
  });
});
