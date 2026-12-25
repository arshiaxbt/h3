import { beforeEach, vi } from "vitest";
import { describeMatrix } from "./_setup.ts";
import { H3 } from "../src/h3.ts";
import { defineHandler } from "../src/handler.ts";
import { Hono } from "hono";
import { toMiddleware } from "../src/middleware.ts";
import { HTTPError, onDispose, onError, onResponse } from "../src/index.ts";
import { kHandled, kNotFound } from "../src/response.ts";

describeMatrix("middleware", (t, { it, expect }) => {
  beforeEach(() => {
    t.app.use((event) => {
      if (event.req.headers.has("x-intercept1")) {
        return "Intercepted 1";
      }
      event.context._middleware = [];
      (event.context._middleware as string[]).push(`(event)`);
    });

    t.app.use(async (event) => {
      (event.context._middleware as string[]).push(`async (event)`);
      await Promise.resolve();
    });

    t.app.use(async (event, next) => {
      (event.context._middleware as string[]).push(`async (event, next)`);
      const value = await next();
      return value;
    });

    t.app.use(async (event, next) => {
      (event.context._middleware as string[]).push(`async (event, next) (passthrough)`);
      await next();
    });

    t.app.use((event, next) => {
      (event.context._middleware as string[]).push(`(event, next)`);
      return next();
    });

    t.app.use(
      "/test/**",
      new H3().all("/test", (event) =>
        event.req.headers.has("x-async") ? Promise.resolve("Hello World!") : "Hello World!",
      ).handler,
      {
        method: "GET",
        match: (event) => !event.req.headers.has("x-skip"),
      },
    );

    t.app.use(
      "/custom-404",
      () =>
        new Response("Not found", {
          status: 404,
          statusText: "Page not found",
        }),
    );

    let count = 0;
    t.app.get(
      "/**",
      defineHandler({
        middleware: [
          (event) => {
            (event.context._middleware as string[]).push(`route (define)`);
          },
        ],
        handler: (event) => {
          count++;
          return {
            count,
            log: (event.context._middleware as string[]).join(" > "),
          };
        },
      }),
      {
        middleware: [
          (event) => {
            (event.context._middleware as string[]).push(`route (register)`);
          },
        ],
      },
    );
  });

  it("should run all middleware in order", async () => {
    const response = await t.app.request("/");
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      log: "(event) > async (event) > async (event, next) > async (event, next) (passthrough) > (event, next) > route (register) > route (define)",
      count: 1,
    });
  });

  it("intercepted middleware", async () => {
    const response = await t.app.request("/", {
      headers: { "x-intercept1": "1" },
    });
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("Intercepted 1");
  });

  it("routed middleware", async () => {
    const response = await t.app.request("/test/");
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("Hello World!");

    const response2 = await t.app.request("/test/", {
      headers: { "x-async": "1" },
    });
    expect(response2.status).toBe(200);
    expect(await response2.text()).toBe("Hello World!");
  });

  it("middleware filters", async () => {
    expect(
      (
        await t.app.request("/test", {
          method: "POST",
        })
      ).status,
    ).toBe(404);

    expect(
      await (
        await t.app.request("/test", {
          headers: { "x-skip": "1" },
        })
      ).text(),
    ).not.toBe("Hello World!");
  });

  it("routed middleware (fallback to main)", async () => {
    const response = await t.app.request("/test/...");
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ log: expect.any(String) });
  });

  it("return custom 404 response in middleware", async () => {
    const result = await t.fetch("/custom-404");
    expect(result.status).toBe(404);
    expect(result.statusText).toBe("Page not found");
  });

  it("can mount sub-router as middleware", async () => {
    t.app.get("/", () => "hi!");

    const honoApp = new Hono().get("/hello", (c) => {
      return c.text("world");
    });
    t.app.use(toMiddleware(honoApp));

    const res = await t.fetch("/hello");
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("world");

    const res2 = await t.fetch("/");
    expect(res2.status).toBe(200);
    expect(await res2.text()).toBe("hi!");
  });

  it("GET-scoped global middleware also runs for HEAD requests", async () => {
    const app = new H3();
    const seen: string[] = [];
    app.use(
      (event) => {
        seen.push(event.req.method);
      },
      { method: "GET" },
    );
    app.get("/foo", () => "hello");

    const headRes = await app.request("/foo", { method: "HEAD" });
    expect(headRes.status).toBe(200);
    expect(await headRes.text()).toBe("");

    const postRes = await app.request("/foo", { method: "POST" });
    expect(postRes.status).toBe(404); // no POST route; POST-scoped exclusion still holds

    expect(seen).toEqual(["HEAD"]); // ran for HEAD, not for POST
  });

  it('onResponse() does not duplicate "Set-Cookie" headers', async () => {
    // onResponse uses toResponse() internally (#1259)
    t.app.use(onResponse(() => {}));

    t.app.use((event) => {
      event.res.headers.append("Set-Cookie", "session=abc123; Path=/; HttpOnly");
      return new Response("Hello");
    });

    const res = await t.fetch("/");
    expect(res.status).toBe(200);
    expect(res.headers.getSetCookie()).toMatchObject(["session=abc123; Path=/; HttpOnly"]);
  });

  // Regression for #1477: the Uint8Array branch used to set `content-length` on
  // `event.res.headers` after it had already been cleared, losing the header and
  // re-populating `event.res`, which a second `toResponse()` pass (e.g. this
  // `onResponse()` middleware, #1259) would then merge as stale/duplicated headers.
  it("keeps content-length for a Uint8Array response without duplicating headers (#1477)", async () => {
    t.app.use(onResponse(() => {}));

    t.app.use((event) => {
      event.res.headers.append("Set-Cookie", "session=abc123; Path=/; HttpOnly");
      return new Uint8Array([1, 2, 3]);
    });

    const res = await t.fetch("/");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-length")).toBe("3");
    expect(res.headers.getSetCookie()).toMatchObject(["session=abc123; Path=/; HttpOnly"]);
  });

  // Regression: `event.url.pathname` is canonicalized before matching (needless
  // escapes like `%40` decoded to `@`), but a route filter string passed to
  // `use(route, ...)` was handed to `routeToRegExp()` raw — so an escaped filter
  // like `/%40admin/**` could never match the canonicalized pathname of a
  // request for `/@admin/...`.
  it("canonicalizes a needlessly-escaped route filter passed to use()", async () => {
    let ran = false;
    t.app.use("/%40admin/**", () => {
      ran = true;
    });
    t.app.get("/@admin/x", () => "ok");

    const res = await t.fetch("/@admin/x");
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("ok");
    expect(ran).toBe(true);
  });
});

// Regression: `use(route, ...)` used to compile its own regex for the route
// filter while the router matched with rou3, and the two disagreed — so a
// request could reach a handler with the guard registered for it skipped.
// A `:param` regex was `[^/]+`, rejecting the empty segment rou3's trie accepted
// (`/admin//` reached `/admin/:id` with `id: ""`), and the `/**` regex made the
// separator optional (`/admin/**` also fired on `/adminx`). Both matchers are
// now rou3, so the scope of a `use()` is the match-set of the same pattern.
describeMatrix("middleware route scope", (t, { it, expect }) => {
  // Every path here is routed by its own pattern, so its guard must fire.
  const scopes = [
    // `:id` needs a value, so `/admin//` is not routed; `*` accepts an empty one.
    { route: "/admin/:id", paths: ["/admin/7", "/admin/7/"] },
    { route: "/admin/**", paths: ["/admin", "/admin/", "/admin//", "/admin/x", "/admin/x/y"] },
    // A named `**` needs at least one segment, so `/files` itself is not routed.
    { route: "/files/**:rest", paths: ["/files/a", "/files/a/b", "/files/a/b/"] },
    { route: "/a/*", paths: ["/a", "/a/", "/a//", "/a/x", "/a/x/"] },
    { route: "/api", paths: ["/api", "/api/"] },
  ];

  for (const { route, paths } of scopes) {
    it(`guards every path routed by ${route}`, async () => {
      t.app.use(route, () => "DENIED");
      t.app.all(route, () => "ALLOWED");
      for (const path of paths) {
        const res = await t.fetch(path);
        expect(await res.text(), `${route} vs ${path}`).toBe("DENIED");
      }
    });
  }

  it("does not let a `/**` scope bleed past the segment boundary", async () => {
    const seen: string[] = [];
    t.app.use("/admin/**", (event) => {
      seen.push(event.url.pathname);
    });
    t.app.get("/**", () => "ok");

    for (const path of ["/adminx", "/administrator", "/admin-panel", "/ad"]) {
      expect(await (await t.fetch(path)).text()).toBe("ok");
    }
    expect(seen).toEqual([]);

    await t.fetch("/admin/x");
    expect(seen).toEqual(["/admin/x"]);
  });

  // A leading empty segment is only reachable in web mode: the node test client
  // resolves `//admin/...` against its base URL as a protocol-relative URL.
  it.skipIf(t.target === "node")("guards a path with an empty leading segment", async () => {
    t.app.use(String.raw`/([^\x2f]*)/admin/**`, () => "DENIED");
    t.app.get(String.raw`/([^\x2f]*)/admin/users`, () => "ALLOWED");

    const res = await t.app.request(new Request("http://localhost//admin/users"));
    expect(await res.text()).toBe("DENIED");
  });

  // `on()` percent-encoded these (via `new URL(route, "http://_")`) while
  // `use()` kept them literal, so the route was reachable at its encoded path
  // while its guard, registered from the same string, matched nothing.
  // See `normalizeRoute` in src/utils/internal/path.ts.
  const unencodedScopes = [
    { route: "/café/secret", guard: "/café/**", path: "/caf%C3%A9/secret" },
    { route: "/a b/secret", guard: "/a b/**", path: "/a%20b/secret" },
    // h3 leaves `^` as written (a regex operator), but rou3 encodes it in literal text.
    { route: "/a^b/secret", guard: "/a^b/**", path: "/a%5Eb/secret" },
    { route: "/a^b", guard: "/a^b", path: "/a%5Eb" },
  ];

  for (const { route, guard, path } of unencodedScopes) {
    it(`guards ${path} registered as ${guard}`, async () => {
      t.app.use(guard, () => "DENIED");
      t.app.get(route, () => "ALLOWED");

      expect(await (await t.fetch(path)).text()).toBe("DENIED");
    });
  }

  it("exposes rou3 param names in middlewareParams", async () => {
    let params: Record<string, string> | undefined;
    t.app.use("/mix/(\\w+)/:id/**:rest", (event) => {
      params = event.context.middlewareParams;
    });
    t.app.get("/**", () => "ok");

    await t.fetch("/mix/q/7/a/b");
    expect(params).toEqual({ "0": "q", id: "7", rest: "a/b" });
  });
});

// Regression: `use(fn, { method })` uppercased the scope but compared it against
// a raw `event.req.method`, so a guard scoped to a method was skipped whenever
// the request spelled that method in any other case — and a skipped middleware
// falls through to the method-agnostic route (fail-open), unlike a method-scoped
// route, which just 404s. `new Request()` only normalizes the fetch spec's fixed
// token list (DELETE/GET/HEAD/OPTIONS/POST/PUT), so `patch` reaches handlers
// verbatim through `app.fetch()` on every runtime.
describeMatrix("middleware method scope", (t, { it, expect }) => {
  // `t.app.request()` instead of `t.fetch()`: in node mode the latter goes over a
  // real socket, and llhttp rejects an unknown-cased method token with a 400
  // before h3 sees it. The in-process path is the one that is actually reachable.
  const request = (method: string) => t.app.request("http://localhost/secret", { method });

  for (const method of ["PATCH", "patch", "PaTcH"]) {
    it(`guards a PATCH-scoped route spelled ${method}`, async () => {
      t.app.use(() => "DENIED", { method: "PATCH" });
      t.app.all("/secret", () => "SECRET");

      expect(await (await request(method)).text()).toBe("DENIED");
    });
  }

  it("does not match a genuinely different method", async () => {
    let ran = false;
    t.app.use(
      () => {
        ran = true;
        return "DENIED";
      },
      { method: "PATCH" },
    );
    t.app.all("/secret", () => "SECRET");

    for (const method of ["POST", "post"]) {
      expect(await (await request(method)).text(), method).toBe("SECRET");
    }
    expect(ran).toBe(false);
  });

  it("matches HEAD for a lowercase `get` scope", async () => {
    const seen: string[] = [];
    t.app.use((event) => void seen.push(event.req.method), { method: "get" });
    t.app.get("/foo", () => "hello");

    const res = await t.app.request("http://localhost/foo", { method: "HEAD" });
    expect(res.status).toBe(200);
    expect(seen).toEqual(["HEAD"]);
  });

  it("matches an unnormalized `head` token for a GET scope", async () => {
    const seen: string[] = [];
    t.app.use((event) => void seen.push(event.req.method), { method: "GET" });
    t.app.all("/foo", () => "hello");

    // `new Request()` normalizes `head` to `HEAD`; force the token back to model a
    // runtime that hands h3 the method as it arrived on the wire.
    const req = new Request("http://localhost/foo", { method: "HEAD" });
    Object.defineProperty(req, "method", { value: "head", configurable: true });

    const res = await t.app.request(req);
    expect(res.status).toBe(200);
    expect(seen).toEqual(["head"]);
  });
});

describeMatrix("onError middleware", (t, { it, expect }) => {
  it("catches unmatched route 404 (#1689)", async () => {
    t.app.use(onError((error) => new Response(`caught ${error.status}`, { status: 418 })));
    t.app.get("/ok", () => "ok");

    const res = await t.fetch("/missing");
    expect(res.status).toBe(418);
    expect(await res.text()).toBe("caught 404");
    expect((await t.fetch("/ok")).status).toBe(200);
  });

  it("keeps the default 404 when the hook returns nothing", async () => {
    t.app.use(onError(() => {}));

    const res = await t.fetch("/missing");
    expect(res.status).toBe(404);
    expect((await res.json()).message).toMatch(
      /^Cannot find any route matching \[GET\] .*\/missing$/,
    );
  });

  it("nested app with onError still falls through to the parent app", async () => {
    const inner = new H3()
      .use(onError(() => new Response("inner caught", { status: 418 })))
      .get("/inner", () => "inner");
    t.app.use(toMiddleware(inner));
    t.app.use(onError(() => new Response("outer caught", { status: 418 })));
    t.app.get("/outer", () => "outer");

    expect(await (await t.fetch("/inner")).text()).toBe("inner");
    expect(await (await t.fetch("/outer")).text()).toBe("outer");
    expect(await (await t.fetch("/missing")).text()).toBe("outer caught");
  });
});

describeMatrix("onResponse middleware", (t, { it, expect }) => {
  it("runs when a handler throws an HTTPError or Error (#1762)", async () => {
    const seen: string[] = [];
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    t.app.use(
      onResponse((response, event) => {
        seen.push(`${event.url.pathname} ${response.status}`);
      }),
    );
    t.app.get("/ok", () => "ok");
    t.app.get("/denied", () => {
      throw new HTTPError({ status: 401 });
    });
    t.app.get("/boom", () => {
      throw new Error("boom");
    });

    expect((await t.fetch("/ok")).status).toBe(200);
    expect((await t.fetch("/denied")).status).toBe(401);
    expect((await t.fetch("/boom")).status).toBe(500);
    expect((await t.fetch("/missing")).status).toBe(404);

    expect(seen).toEqual(["/ok 200", "/denied 401", "/boom 500", "/missing 404"]);
    expect(t.hooks.onResponse).toHaveBeenCalledTimes(4);
    expect(t.hooks.onError).toHaveBeenCalledTimes(3);
    t.errors = [];
    consoleError.mockRestore();
  });

  it("normalizes non-Error throws without leaking them as 200 responses", async () => {
    const seen: number[] = [];
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    t.app.use(
      onResponse((response) => {
        seen.push(response.status);
      }),
    );
    t.app.get("/num", () => {
      throw 418;
    });
    t.app.get("/obj", () => {
      throw { secret: "db-password", status: 403 };
    });
    t.app.get("/str", () => {
      throw "internal-secret";
    });

    const numRes = await t.fetch("/num");
    expect(numRes.status).toBe(418);

    const objRes = await t.fetch("/obj");
    expect(objRes.status).toBe(500);
    expect(await objRes.text()).not.toContain("db-password");

    const strRes = await t.fetch("/str");
    expect(strRes.status).toBe(500);
    expect(await strRes.text()).not.toContain("internal-secret");

    expect(seen).toEqual([418, 500, 500]);
    t.errors = [];
    consoleError.mockRestore();
  });

  it("respects app silent, onError replacement, and errHeaders on thrown errors", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const seen: number[] = [];
    const appOnResponse = vi.fn();
    const appOnError = vi.fn((error: HTTPError) => {
      if (error.status === 401) {
        return new Response("custom-denied", { status: 418 });
      }
    });
    const app = new H3({
      silent: true,
      onError: appOnError,
      onResponse: appOnResponse,
    });
    app.use(
      onResponse((response) => {
        seen.push(response.status);
      }),
    );
    app.get("/denied", () => {
      throw new HTTPError({ status: 401 });
    });
    app.get("/boom", (event) => {
      event.res.headers.set("x-success", "1");
      event.res.errHeaders.set("x-error", "1");
      throw new Error("boom");
    });

    const denied = await app.request("/denied");
    expect(denied.status).toBe(418);
    expect(await denied.text()).toBe("custom-denied");

    const boom = await app.request("/boom");
    expect(boom.status).toBe(500);
    expect(boom.headers.get("x-error")).toBe("1");
    expect(boom.headers.get("x-success")).toBeNull();

    expect(seen).toEqual([418, 500]);
    expect(appOnError).toHaveBeenCalledTimes(2);
    expect(appOnResponse).toHaveBeenCalledTimes(2);
    expect(consoleError).not.toHaveBeenCalled();
    consoleError.mockRestore();
  });

  it("can replace an error response returned from the hook", async () => {
    t.app.use(
      onResponse((response) => {
        if (response.status === 401) {
          return new Response("replaced", { status: 403 });
        }
      }),
    );
    t.app.get("/denied", () => {
      throw new HTTPError({ status: 401 });
    });

    const res = await t.fetch("/denied");
    expect(res.status).toBe(403);
    expect(await res.text()).toBe("replaced");
    expect(t.hooks.onResponse).toHaveBeenCalledTimes(1);
    expect(t.hooks.onError).toHaveBeenCalledTimes(1);
  });

  it("rethrows kHandled without calling the hook", async () => {
    const hook = vi.fn();
    t.app.use(onResponse(hook));
    t.app.get("/handled", () => {
      throw kHandled;
    });

    const res = await t.fetch("/handled");
    expect(res.status).toBe(200);
    expect(hook).not.toHaveBeenCalled();
  });

  it("nested app with onResponse falls through to the parent app on 404", async () => {
    const innerSeen: string[] = [];
    const outerSeen: string[] = [];
    const inner = new H3()
      .use(
        onResponse(
          (res, event) => void innerSeen.push(`outer:${event.url.pathname} ${res.status}`),
        ),
      )
      .use(
        onResponse(
          (res, event) => void innerSeen.push(`inner:${event.url.pathname} ${res.status}`),
        ),
      )
      .get("/inner", () => "inner");
    t.app.use(
      onResponse((res, event) => void outerSeen.push(`${event.url.pathname} ${res.status}`)),
    );
    t.app.use(toMiddleware(inner));
    t.app.get("/outer", () => "outer");
    t.app.get("/ret-404", () => kNotFound);

    expect(await (await t.fetch("/inner")).text()).toBe("inner");
    expect(await (await t.fetch("/outer")).text()).toBe("outer");
    expect(t.hooks.onError).not.toHaveBeenCalled();

    expect((await t.fetch("/ret-404")).status).toBe(404);
    expect(innerSeen).toEqual(["inner:/inner 200", "outer:/inner 200"]);
    expect(outerSeen).toEqual(["/inner 200", "/outer 200", "/ret-404 404"]);
    expect(t.hooks.onError).toHaveBeenCalledTimes(1);
  });

  it("sync nested app.handler fallthrough does not suppress outer onResponse on kNotFound", async () => {
    const outerSeen: string[] = [];
    const syncInner = new H3().get("/sync-inner", () => "sync-inner");
    t.app.use(
      onResponse((res, event) => void outerSeen.push(`${event.url.pathname} ${res.status}`)),
    );
    t.app.use(syncInner.handler);
    t.app.get("/ret-404", () => kNotFound);

    expect(await (await t.fetch("/sync-inner")).text()).toBe("sync-inner");
    expect((await t.fetch("/ret-404")).status).toBe(404);
    expect(outerSeen).toEqual(["/sync-inner 200", "/ret-404 404"]);
  });

  it("composes with onError() middleware in both orders for thrown errors and 404s", async () => {
    // Order 1: onError outer, onResponse inner
    const order1: string[] = [];
    const app1 = new H3({ silent: true });
    app1.use(
      onError((err) => {
        order1.push(`error:${err.status}`);
        if (err.status === 401) {
          return new Response("handled-401", { status: 418 });
        }
      }),
    );
    app1.use(
      onResponse((res) => {
        order1.push(`response:${res.status}`);
      }),
    );
    app1.get("/handled", () => {
      throw new HTTPError({ status: 401 });
    });
    app1.get("/rethrown", () => {
      throw new HTTPError({ status: 503 });
    });

    const r1 = await app1.request("/handled");
    expect(r1.status).toBe(418);
    expect(await r1.text()).toBe("handled-401");
    expect((await app1.request("/rethrown")).status).toBe(503);
    expect((await app1.request("/missing")).status).toBe(404);
    expect(order1).toEqual([
      "error:401",
      "response:418",
      "error:503",
      "response:503",
      "error:404",
      "response:404",
    ]);

    // Order 2: onResponse outer, onError inner
    const order2: string[] = [];
    const app2 = new H3({ silent: true });
    app2.use(
      onResponse((res) => {
        order2.push(`response:${res.status}`);
      }),
    );
    app2.use(
      onError((err) => {
        order2.push(`error:${err.status}`);
        if (err.status === 401) {
          return new Response("handled-401", { status: 418 });
        }
      }),
    );
    app2.get("/handled", () => {
      throw new HTTPError({ status: 401 });
    });
    app2.get("/rethrown", () => {
      throw new HTTPError({ status: 503 });
    });

    expect((await app2.request("/handled")).status).toBe(418);
    expect((await app2.request("/rethrown")).status).toBe(503);
    expect((await app2.request("/missing")).status).toBe(404);
    expect(order2).toEqual([
      "error:401",
      "response:418",
      "error:503",
      "response:503",
      "error:404",
      "response:404",
    ]);

    // Order 3: global onError + route-level onResponse
    const order3: string[] = [];
    const app3 = new H3({ silent: true });
    app3.use(
      onError((err) => {
        order3.push(`global-error:${err.status}`);
        return new Response("global-handled", { status: 418 });
      }),
    );
    app3.get(
      "/route",
      () => {
        throw new HTTPError({ status: 401 });
      },
      {
        middleware: [
          onResponse((res) => {
            order3.push(`route-response:${res.status}`);
          }),
        ],
      },
    );

    const r3 = await app3.request("/route");
    expect(r3.status).toBe(418);
    expect(await r3.text()).toBe("global-handled");
    expect(order3).toEqual(["global-error:401", "route-response:418"]);
  });

  it("toMiddleware(inner) does not fall through when inner route throws HTTPError(404)", async () => {
    const innerSeen: number[] = [];
    const inner = new H3()
      .use(onResponse((res) => void innerSeen.push(res.status)))
      .get("/item", () => {
        throw new HTTPError({ status: 404, message: "item missing" });
      });
    t.app.use(toMiddleware(inner));
    t.app.get("/**", () => "fallback");

    const res = await t.fetch("/item");
    expect(res.status).toBe(404);
    expect((await res.json()).message).toBe("item missing");
    expect(innerSeen).toEqual([404]);
  });

  it("mount() restores event.url.pathname before onError and onResponse run on thrown errors", async () => {
    const seen: string[] = [];
    const subApp = new H3();
    subApp.use(
      onResponse((res, event) => {
        seen.push(`response:${event.url.pathname}:${res.status}`);
      }),
    );
    subApp.use(() => {
      throw new HTTPError({ status: 401 });
    });
    subApp.get("/test", () => "ok");

    t.app.mount("/api", subApp);
    t.app.config.onError = (error, event) => {
      seen.push(`error:${event.url.pathname}:${error.status}`);
    };

    const res = await t.fetch("/api/test");
    expect(res.status).toBe(401);
    expect(seen).toEqual(["error:/api/test:401", "response:/api/test:401"]);
  });

  it("runs before global onResponse and onDispose on normal and error responses", async () => {
    for (const path of ["/ok", "/boom"]) {
      const calls: string[] = [];
      let disposed = false;
      t.hooks.onResponse.mockImplementationOnce(() => {
        calls.push("app:onResponse");
      });
      t.app.use(
        onResponse((_res, event) => {
          if (event.url.pathname === path) {
            calls.push("middleware:onResponse");
          }
        }),
      );
      if (path === "/ok") {
        t.app.get("/ok", (event) => {
          onDispose(event, () => {
            calls.push("dispose");
            disposed = true;
          });
          return "ok";
        });
      } else {
        t.app.get("/boom", (event) => {
          onDispose(event, () => {
            calls.push("dispose");
            disposed = true;
          });
          throw new HTTPError({ status: 500 });
        });
      }

      const res = await t.fetch(path);
      await res.text();
      await vi.waitFor(() => {
        expect(disposed).toBe(true);
      });
      expect(calls, path).toEqual(["middleware:onResponse", "app:onResponse", "dispose"]);
    }
  });

  it("runs when a matched route returns or throws kNotFound", async () => {
    const seen: string[] = [];
    t.app.use(
      onResponse((res, event) => {
        seen.push(`${event.url.pathname} ${res.status}`);
      }),
    );
    t.app.get("/ret-404", () => kNotFound);
    t.app.get("/throw-404", () => {
      throw kNotFound;
    });

    expect((await t.fetch("/ret-404")).status).toBe(404);
    expect((await t.fetch("/throw-404")).status).toBe(404);
    expect(seen).toEqual(["/ret-404 404", "/throw-404 404"]);
  });

  it("does not invoke app.config.onError twice when a deferred onResponse hook throws", async () => {
    const seen: string[] = [];
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    t.app.use(
      onResponse((res) => {
        seen.push(`outer:${res.status}`);
      }),
    );
    t.app.use(
      onResponse((res) => {
        seen.push(`inner:${res.status}`);
        throw new Error("hook boom");
      }),
    );
    t.app.get("/boom", () => {
      throw new HTTPError({ status: 401 });
    });

    const res = await t.fetch("/boom");
    expect(res.status).toBe(500);
    expect(seen).toEqual(["inner:401", "outer:500"]);
    expect(t.hooks.onError).toHaveBeenCalledTimes(1);
    expect(t.hooks.onResponse).toHaveBeenCalledTimes(1);
    consoleError.mockRestore();
  });
});
