import { env } from "./env";

/**
 * Instagram API with Unified Login (the only Instagram setup Meta offers to apps created since
 * late 2026). Sign-in is Facebook Login for Business with a configuration id; the code exchange
 * returns a Business Integration System User token that does not expire. All Graph calls go to
 * graph.facebook.com and address the Instagram professional account by its id (/me is the
 * system user, not the Instagram account).
 */

export const FB_GRAPH_HOST = "https://graph.facebook.com";

export function graphBase(): string {
  return `${FB_GRAPH_HOST}/${env().IG_API_VERSION}`;
}

export function facebookCallbackUrl(): string {
  return `${env().PUBLIC_URL}/oauth/facebook-callback`;
}

/** Facebook Login for Business dialog for our configuration (Instagram account asset only). */
export function loginDialogUrl(state: string): string {
  const u = new URL(`https://www.facebook.com/${env().IG_API_VERSION}/dialog/oauth`);
  u.searchParams.set("client_id", env().META_APP_ID);
  u.searchParams.set("config_id", env().META_LOGIN_CONFIG_ID);
  u.searchParams.set("redirect_uri", facebookCallbackUrl());
  u.searchParams.set("response_type", "code");
  u.searchParams.set("override_default_response_type", "true");
  u.searchParams.set("state", state);
  return u.toString();
}

async function getJson(fetchImpl: typeof fetch, url: URL, token?: string): Promise<Record<string, unknown>> {
  const res = await fetchImpl(url.toString(), {
    headers: { accept: "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
  });
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  return res.ok ? body : { error: body.error ?? { status: res.status } };
}

/**
 * Proves that a pasted App Secret really belongs to our app: Meta only issues an app token for
 * the matching id + secret pair. Nothing is stored unless this succeeds.
 */
export async function appSecretIsValid(secret: string, fetchImpl: typeof fetch = fetch): Promise<boolean> {
  if (!/^[0-9a-f]{32}$/i.test(secret)) return false;
  const u = new URL(`${graphBase()}/oauth/access_token`);
  u.searchParams.set("client_id", env().META_APP_ID);
  u.searchParams.set("client_secret", secret);
  u.searchParams.set("grant_type", "client_credentials");
  const body = await getJson(fetchImpl, u);
  return typeof body.access_token === "string" && body.access_token.length > 0;
}

/** Login code -> Business Integration System User token (never expires). */
export async function exchangeCode(code: string, appSecret: string, fetchImpl: typeof fetch = fetch): Promise<string | undefined> {
  const u = new URL(`${graphBase()}/oauth/access_token`);
  u.searchParams.set("client_id", env().META_APP_ID);
  u.searchParams.set("client_secret", appSecret);
  u.searchParams.set("redirect_uri", facebookCallbackUrl());
  u.searchParams.set("code", code);
  const body = await getJson(fetchImpl, u);
  return typeof body.access_token === "string" ? body.access_token : undefined;
}

export interface AssignedAccount {
  id: string;
  username: string;
  name?: string;
  profile_picture_url?: string;
}

/** Instagram accounts the person shared with the app in the login dialog. */
export async function assignedInstagramAccounts(token: string, fetchImpl: typeof fetch = fetch): Promise<AssignedAccount[]> {
  const u = new URL(`${graphBase()}/me/assigned_instagram_accounts`);
  u.searchParams.set("fields", "id,username,name,profile_picture_url");
  const body = await getJson(fetchImpl, u, token);
  const data = Array.isArray(body.data) ? (body.data as Array<Record<string, unknown>>) : [];
  const out: AssignedAccount[] = [];
  for (const d of data) {
    if (typeof d.id !== "string") continue;
    let username = typeof d.username === "string" ? d.username : "";
    if (!username) {
      // Some responses carry only the id; read the username from the account itself.
      const p = await getJson(fetchImpl, new URL(`${graphBase()}/${d.id}?fields=username,name,profile_picture_url`), token);
      username = typeof p.username === "string" ? p.username : "";
      Object.assign(d, p);
    }
    if (username) {
      out.push({
        id: d.id,
        username,
        name: typeof d.name === "string" ? d.name : undefined,
        profile_picture_url: typeof d.profile_picture_url === "string" ? d.profile_picture_url : undefined,
      });
    }
  }
  return out;
}
