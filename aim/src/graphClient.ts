import { InstagramClient, InstagramError, type RequestOptions } from "@ig/instagram/client";
import type { TokenStore } from "@ig/instagram/token";
import { FB_GRAPH_HOST } from "./meta";

/** Fields that exist only on graph.instagram.com's /me and are rejected on graph.facebook.com. */
const INSTAGRAM_LOGIN_ONLY_FIELDS = new Set(["user_id", "account_type"]);

/**
 * instagram-mcp's client speaks to graph.instagram.com with an Instagram Login token. With Unified
 * Login the same endpoints live on graph.facebook.com, addressed by the Instagram account id, and
 * the token is a system-user token. This subclass changes only the transport: host, `/me` ->
 * `/{ig-user-id}`, and the two Instagram-Login-only profile fields. All tool logic stays upstream.
 */
export class FacebookGraphClient extends InstagramClient {
  constructor(
    private readonly tokenStore: TokenStore,
    private readonly version: string,
    private readonly igUserId: string,
    private readonly fetcher: typeof fetch = fetch,
  ) {
    super(tokenStore, version, fetcher);
  }

  /** Exposed for tests: the URL a call would go to. */
  buildUrl(path: string, options: RequestOptions = {}): URL {
    let p = path;
    const params = { ...(options.params ?? {}) };
    const isMe = p === "/me" || p.startsWith("/me/") || p.startsWith("/me?");
    if (isMe) p = `/${this.igUserId}${p.slice(3)}`;
    if (isMe && p.endsWith("/conversations")) params.platform ??= "instagram";
    if (typeof params.fields === "string") {
      const kept = params.fields
        .split(",")
        .map((f) => f.trim())
        .filter((f) => f && !INSTAGRAM_LOGIN_ONLY_FIELDS.has(f));
      if (isMe && path === "/me" && !kept.includes("id")) kept.unshift("id");
      params.fields = kept.join(",");
    }
    const url = /^https:\/\//.test(p) ? new URL(p) : new URL(`${FB_GRAPH_HOST}${options.versioned === false ? "" : `/${this.version}`}${p}`);
    for (const [k, v] of Object.entries(params)) if (v !== undefined) url.searchParams.set(k, String(v));
    return url;
  }

  override async request<T = unknown>(path: string, options: RequestOptions = {}): Promise<T> {
    const token = await this.tokenStore.getToken();
    const url = this.buildUrl(path, options);
    if (url.hostname !== "graph.facebook.com") throw new InstagramError("Refused: only graph.facebook.com is allowed", 400);
    const headers: Record<string, string> = { Authorization: `Bearer ${token}`, Accept: "application/json" };
    if (options.body !== undefined) headers["Content-Type"] = "application/json";
    const res = await this.fetcher(url.toString(), {
      method: options.method ?? (options.body === undefined ? "GET" : "POST"),
      headers,
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
    });
    const text = await res.text();
    let data: unknown = undefined;
    try {
      data = text ? JSON.parse(text) : undefined;
    } catch {
      data = text;
    }
    const err =
      data && typeof data === "object" && "error" in data ? ((data as { error: { message?: string; code?: number } }).error ?? {}) : undefined;
    if (!res.ok || err) {
      const code = err?.code;
      throw new InstagramError(`Instagram ${res.status}${code !== undefined ? ` (code ${code})` : ""}: ${err?.message ?? "error"}`, res.status, code, data);
    }
    return data as T;
  }
}
