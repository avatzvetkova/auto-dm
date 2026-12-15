import { sql } from "drizzle-orm";
import { createHash } from "node:crypto";
import { q, db, textArray } from "./db";
import { ensureSchema, audit } from "./schema";
import { env } from "./env";
import { randomToken, sha256 } from "./crypto";
import { getMetaApp } from "./settings";
import { assignedInstagramAccounts, exchangeCode, loginDialogUrl } from "./meta";
import { saveConnectedAccount } from "./instagram";

/**
 * Minimal OAuth 2.1 authorization server for ChatGPT's connector (PKCE S256, dynamic client
 * registration, refresh-token rotation). The person is identified with Facebook Login for Business
 * (Meta's Unified Login): only a login that shares @ava.tzvetkova is accepted. No new password exists.
 */

const ACCESS_TTL_S = 3600;
const REFRESH_TTL_S = 60 * 86_400;
/** ChatGPT's and Claude's OAuth redirect hosts. Anything else is refused at registration. */
const ALLOWED_REDIRECT_HOSTS = new Set(["chatgpt.com", "chat.openai.com", "claude.ai", "claude.com"]);

const json = (body: unknown, status = 200, extra: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store", ...extra } });

export const html = (title: string, body: string, status = 200) =>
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

type Pending =
  | { purpose: "chatgpt"; clientId: string; redirectUri: string; challenge: string; clientState: string }
  | { purpose: "connect" };

async function startFacebookLogin(payload: Pending): Promise<Response> {
  const state = randomToken(24);
  await db().execute(sql`insert into aim_oauth_pending (state, payload, expires_at)
    values (${state}, ${JSON.stringify(payload)}::jsonb, now() + interval '10 minutes')`);
  return Response.redirect(loginDialogUrl(state), 302);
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
  if (!(await getMetaApp())) return html("Системата още не е настроена", `<p>Първо завършете настройката на <a href="${env().PUBLIC_URL}/aim/setup">страницата за свързване</a>.</p>`, 503);
  return startFacebookLogin({ purpose: "chatgpt", clientId, redirectUri, challenge, clientState: p.get("state") ?? "" });
}

/** Starts "Вход с Facebook" from the setup page: connects @ava.tzvetkova to the system. */
export async function startConnect(): Promise<Response> {
  await ensureSchema();
  if (!(await getMetaApp())) return Response.redirect(`${env().PUBLIC_URL}/aim/setup`, 302);
  return startFacebookLogin({ purpose: "connect" });
}

/**
 * Return from the Facebook Login for Business dialog. Exchanges the code for the system-user
 * token, accepts it only if @ava.tzvetkova is among the shared Instagram accounts, stores that
 * account (and only that one), then finishes either the ChatGPT sign-in or the connect flow.
 */
export async function facebookCallback(url: URL, fetchImpl: typeof fetch = fetch): Promise<Response> {
  await ensureSchema();
  const state = url.searchParams.get("state") ?? "";
  const code = url.searchParams.get("code") ?? "";
  const [pending] = await q<{ payload: Pending }>(
    sql`delete from aim_oauth_pending where state = ${state} and expires_at > now() returning payload`,
  );
  if (!pending) return html("Входът не беше завършен", "<p>Връзката е изтекла. Опитайте отново.</p>", 400);
  if (!code) return html("Входът беше прекъснат", "<p>Не беше дадено разрешение. Нищо не е променено.</p>", 400);
  const meta = await getMetaApp();
  if (!meta) return html("Системата още не е настроена", "", 503);

  const token = await exchangeCode(code, meta.appSecret, fetchImpl);
  if (!token) return html("Meta отказа входа", "<p>Опитайте отново.</p>", 400);
  const accounts = await assignedInstagramAccounts(token, fetchImpl);
  const owner = env().OWNER_IG_USERNAME.toLowerCase();
  const mine = accounts.find((a) => a.username.toLowerCase() === owner);
  if (!mine) {
    await audit("oauth.denied", { accounts: accounts.map((a) => a.username) });
    return html(
      "Достъпът е отказан",
      `<p>Тази система е само за @${env().OWNER_IG_USERNAME}. При входа трябва да бъде избран този профил.</p>`,
      403,
    );
  }
  await saveConnectedAccount(mine, token);
  await audit("instagram.connected", { username: mine.username, via: pending.payload.purpose });

  if (pending.payload.purpose === "connect") {
    return html(
      "Профилът е свързан",
      `<p>@${mine.username} е свързан в тестов режим. Нищо не се изпраща и не се публикува без одобрение.</p><p>Този прозорец може да бъде затворен.</p>`,
    );
  }
  const p = pending.payload;
  const ourCode = randomToken(32);
  await db().execute(sql`insert into aim_oauth_codes (code_hash, client_id, redirect_uri, code_challenge, expires_at)
    values (${sha256(ourCode)}, ${p.clientId}, ${p.redirectUri}, ${p.challenge}, now() + interval '5 minutes')`);
  await audit("oauth.login", { client: p.clientId });
  const back = new URL(p.redirectUri);
  back.searchParams.set("code", ourCode);
  if (p.clientState) back.searchParams.set("state", p.clientState);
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
