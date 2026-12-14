/** Wraps a handler: never leaks internal errors or secrets, adds safe headers. */
export function guard(fn: (req: Request) => Promise<Response>) {
  return async (req: Request): Promise<Response> => {
    try {
      const res = await fn(req);
      // Response.redirect() has immutable headers, so copy into a new Response.
      const headers = new Headers(res.headers);
      headers.set("x-content-type-options", "nosniff");
      headers.set("referrer-policy", "no-referrer");
      return new Response(res.body, { status: res.status, headers });
    } catch (e) {
      console.error("handler_error", e instanceof Error ? e.name + ": " + e.message.slice(0, 200) : "unknown");
      return new Response(JSON.stringify({ error: "server_error" }), { status: 500, headers: { "content-type": "application/json" } });
    }
  };
}
