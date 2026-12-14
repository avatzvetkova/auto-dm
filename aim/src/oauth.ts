import { sql } from "drizzle-orm";
import { createHash } from "node:crypto";
import { q, db, textArray } from "./db";
import { ensureSchema, audit } from "./schema";
import { env } from "./env";
import { randomToken, sha256 } from "./crypto";
import { getMetaApp } from "./settings";

/**
 * Minimal OAuth 2.1 authorization server for ChatGPT's connector (PKCE S256, dynamic client
 * registration, refresh-token rotation). The person is identified by signing in with Instagram:
 * only the owner account (@ava.tzvetkova) is accepted. No new password exists anywhere.
 */

const ACCESS_TTL_S = 3600;
const REFRESH_TTL_S = 60 * 86_400;
/** ChatGPT's OAuth redirect hosts. Anything else is refused at registration. */
const ALLOWED_REDIRECT_HOSTS = new Set(["chatgpt.com", "chat.openai.com"]);

const json = (body: unknown, status = 200, extra: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store", ...extra } });

const html = (title: string, body: string, status = 200) =>
  new Response(
    `<!doctype html><html lang="bg"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${title}</title>
     <body style="font-family:system-ui;max-width:34rem;margin:4rem auto;padding:0 1rem;line-height:1.5"><h1 style="font-size:1.3rem">${title}</h1>${body}</body></html>`,
    { status, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } },
  );

export function protectedResourceMetadata(): Response {
  const base = env().PUBLIC_URL;
  return json({ resource: `${base}/mcp`, authorization_servers: [base], bearer_methods_supported: ["header"] });
}

export function authServerMetadata(): Response {
  const base = env().PUBLIC_URL;
  return json({
    issuer: base,
    authorization_endpoint: `${base}/oauth/authorize`,
    token_endpoint: `${base}/oauth/token`,
    registration_endpoint: `${base}/oauth/register`,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none"],
    scopes_supported: ["instagram"],
  });
}

export async function register(req: Request): Promise<Response> {
  await ensureSchema();
  const body = (await req.json().catch(() => ({}))) as { redirect_uris?: string[]; client_name?: string };
  const uris = (body.redirect_uris ?? []).filter((u) => {
    try {
      const url = new URL(u);
      return url.protocol === "https:" && ALLOWED_REDIRECT_HOSTS.has(url.hostname);
    } catch {
      return false;
    }
  });
  if (!uris.length) return json({ error: "invalid_redirect_uri" }, 400);
  const clientId = `aim_${randomToken(16)}`;
  await db().execute(sql`insert into aim_oauth_clients (client_id, client_name, redirect_uris) values (${clientId}, ${body.client_name ?? null}, ${textArray(uris)})`);
  return json({ client_id: clientId, redirect_uris: uris, token_endpoint_auth_method: "none", grant_types: ["authorization_code", "refresh_token"] }, 201);
}

export async function authorize(url: URL): Promise<Response> {
  await ensureSchema();
  const p = url.searchParams;
  const clientId = p.get("client_id") ?? "";
  const redirectUri = p.get("redirect_uri") ?? "";
  const challenge = p.get("code_challenge") ?? "";
  if (p.get("response_type") !== "code" || p.get("code_challenge_method") !== "S256" || !challenge)
    return html("Грешна заявка", "<p>Липсват задължителни параметри (PKCE).</p>", 400);
  const [client] = await q<{ redirect_uris: string[] }>(sql`select redirect_uris from aim_oauth_clients where client_id = ${clientId}`);
  if (!client || !client.redirect_uris.includes(redirectUri)) return html("Непознато приложение", "<p>Тази връзка не е разрешена.</p>", 400);
  const meta = await getMetaApp();
  if (!meta) return html("Системата още не е настроена", "<p>Първо трябва да се свърже Meta приложението в auto-dm.</p>", 503);

  const state = randomToken(24);
  await db().execute(sql`insert into aim_oauth_pending (state, payload, expires_at)
    values (${state}, ${JSON.stringify({ clientId, redirectUri, challenge, clientState: p.get("state") ?? "" })}::jsonb, now() + interval '10 minutes')`);
  const ig = new URL("https://www.instagram.com/oauth/authorize");
  ig.searchParams.set("client_id", meta.appId);
  ig.searchParams.set("redirect_uri", `${env().PUBLIC_URL}/oauth/instagram-callback`);
  ig.searchParams.set("response_type", "code");
  ig.searchParams.set("scope", "instagram_business_basic");
  ig.searchParams.set("state", state);
  return Response.redirect(ig.toString(), 302);
}

export async function instagramCallback(url: URL, fetchImpl: typeof fetch = fetch): Promise<Response> {
  await ensureSchema();
  const state = url.searchParams.get("state") ?? "";
  const code = url.searchParams.get("code") ?? "";
  const [pending] = await q<{ payload: { clientId: string; redirectUri: string; challenge: string; clientState: string } }>(
    sql`delete from aim_oauth_pending where state = ${state} and expires_at > now() returning payload`,
  );
  if (!pending || !code) return html("Входът не беше завършен", "<p>Опитайте отново от ChatGPT.</p>", 400);
  const meta = await getMetaApp();
  if (!meta) return html("Системата още не е настроена", "", 503);

  const form = new URLSearchParams({
    client_id: meta.appId,
    client_secret: meta.appSecret,
    grant_type: "authorization_code",
    redirect_uri: `${env().PUBLIC_URL}/oauth/instagram-callback`,
    code,
  });
  const tokRes = await fetchImpl("https://api.instagram.com/oauth/access_token", { method: "POST", body: form });
  const tok = (await tokRes.json().catch(() => ({}))) as { access_token?: string };
  if (!tok.access_token) return html("Instagram отказа входа", "<p>Опитайте отново.</p>", 400);
  const meRes = await fetchImpl(`https://graph.instagram.com/${env().IG_API_VERSION}/me?fields=username&access_token=${encodeURIComponent(tok.access_token)}`);
  const me = (await meRes.json().catch(() => ({}))) as { username?: string };
  if ((me.username ?? "").toLowerCase() !== env().OWNER_IG_USERNAME.toLowerCase()) {
    await audit("oauth.denied", { username: me.username ?? null });
    return html("Достъпът е отказан", `<p>Тази система е само за @${env().OWNER_IG_USERNAME}.</p>`, 403);
  }

  const ourCode = randomToken(32);
  await db().execute(sql`insert into aim_oauth_codes (code_hash, client_id, redirect_uri, code_challenge, expires_at)
    values (${sha256(ourCode)}, ${pending.payload.clientId}, ${pending.payload.redirectUri}, ${pending.payload.challenge}, now() + interval '5 minutes')`);
  await audit("oauth.login", { client: pending.payload.clientId });
  const back = new URL(pending.payload.redirectUri);
  back.searchParams.set("code", ourCode);
  if (pending.payload.clientState) back.searchParams.set("state", pending.payload.clientState);
  return Response.redirect(back.toString(), 302);
}

async function issueTokens(clientId: string) {
  const access = randomToken(32);
  const refresh = randomToken(32);
  await db().execute(sql`insert into aim_oauth_tokens (token_hash, kind, client_id, expires_at) values
    (${sha256(access)}, 'access', ${clientId}, now() + make_interval(secs => ${ACCESS_TTL_S})),
    (${sha256(refresh)}, 'refresh', ${clientId}, now() + make_interval(secs => ${REFRESH_TTL_S}))`);
  return json({ access_token: access, token_type: "Bearer", expires_in: ACCESS_TTL_S, refresh_token: refresh, scope: "instagram" });
}

export async function token(req: Request): Promise<Response> {
  await ensureSchema();
  const form = new URLSearchParams(await req.text());
  const grant = form.get("grant_type");
  const clientId = form.get("client_id") ?? "";
  if (grant === "authorization_code") {
    const code = form.get("code") ?? "";
    const verifier = form.get("code_verifier") ?? "";
    const [row] = await q<{ client_id: string; redirect_uri: string; code_challenge: string }>(sql`
      update aim_oauth_codes set used = true
      where code_hash = ${sha256(code)} and used = false and expires_at > now()
      returning client_id, redirect_uri, code_challenge`);
    if (!row || row.client_id !== clientId || row.redirect_uri !== (form.get("redirect_uri") ?? row.redirect_uri))
      return json({ error: "invalid_grant" }, 400);
    const computed = createHash("sha256").update(verifier).digest("base64url");
    if (computed !== row.code_challenge) return json({ error: "invalid_grant", error_description: "PKCE" }, 400);
    return issueTokens(clientId);
  }
  if (grant === "refresh_token") {
    const [row] = await q<{ client_id: string }>(sql`
      update aim_oauth_tokens set revoked = true
      where token_hash = ${sha256(form.get("refresh_token") ?? "")} and kind = 'refresh' and revoked = false and expires_at > now()
      returning client_id`);
    if (!row || row.client_id !== clientId) return json({ error: "invalid_grant" }, 400);
    return issueTokens(clientId);
  }
  return json({ error: "unsupported_grant_type" }, 400);
}

/** Returns null when the bearer token is valid, otherwise the 401 response ChatGPT expects. */
export async function requireBearer(req: Request): Promise<Response | null> {
  await ensureSchema();
  const auth = req.headers.get("authorization") ?? "";
  const tokenValue = auth.startsWith("Bearer ") ? auth.slice(7) : "";
  if (tokenValue) {
    const rows = await q(sql`select 1 from aim_oauth_tokens where token_hash = ${sha256(tokenValue)} and kind = 'access'
                             and revoked = false and expires_at > now()`);
    if (rows.length) return null;
  }
  return json({ error: "unauthorized" }, 401, {
    "www-authenticate": `Bearer resource_metadata="${env().PUBLIC_URL}/.well-known/oauth-protected-resource"`,
  });
}

/** Revokes every ChatGPT session (used by the emergency "disconnect ChatGPT" procedure). */
export async function revokeAll() {
  await db().execute(sql`update aim_oauth_tokens set revoked = true where revoked = false`);
}
