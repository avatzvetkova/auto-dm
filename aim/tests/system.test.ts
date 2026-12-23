import { beforeAll, describe, expect, it } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { sql } from "drizzle-orm";
import { createHash } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import * as schema from "@/server/db/schema";
import { setDbForTests, q, db } from "../src/db";
import { encrypt } from "../src/crypto";
import { buildServer } from "../src/mcpServer";
import { ensureSchema } from "../src/schema";
import * as oauth from "../src/oauth";
import { processMessages } from "../src/jobs";
import { getAimSettings, getAutodmEnabled, setAimSetting } from "../src/settings";
import { classifyIntents, detectLanguage } from "../src/classify";

process.env.DATABASE_URL = "postgres://test@localhost/test";
process.env.APP_SECRET = "x".repeat(48);
process.env.PUBLIC_URL = "https://aim.example.netlify.app";

let client: Client;

async function call(name: string, args: Record<string, unknown> = {}) {
  const res = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: Array<{ text: string }> };
  const text = res.content[0]?.text ?? "";
  let data: unknown = text;
  try {
    data = JSON.parse(text);
  } catch {}
  return { isError: !!res.isError, data: data as any };
}

async function connect() {
  const server = await buildServer();
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  client = new Client({ name: "test", version: "1" });
  await client.connect(b);
}

beforeAll(async () => {
  const pg = new PGlite();
  await pg.exec("create role anon; create role authenticated; create role service_role;").catch(() => {});
  const d = drizzle(pg, { schema });
  await migrate(d, { migrationsFolder: "../drizzle/migrations" });
  setDbForTests(d as never);
  await ensureSchema();
  await db().insert(schema.instagramAccounts).values({
    igUserId: "17840000000000001",
    username: "ava.tzvetkova",
    accessTokenEnc: encrypt("TEST_TOKEN"),
    isActive: true,
  });
  await db().insert(schema.settings).values([
    { key: "meta.appId", value: { v: "123456" } },
    { key: "meta.appSecret", value: { enc: encrypt(JSON.stringify("app-secret")) } },
  ]);
  await connect();
});

describe("ChatGPT rule management (create, edit, activate, deactivate)", () => {
  let campaignId = "";
  let ruleId = "";

  it("lists both our tools and instagram-mcp tools", async () => {
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name);
    expect(names).toContain("aim_create_rule");
    expect(names).toContain("ig_list_comments");
    expect(names).toContain("ig_account_insights");
    // write tools are marked as writes so ChatGPT asks for confirmation
    expect(tools.find((t) => t.name === "aim_set_rule_active")?.annotations?.readOnlyHint).toBe(false);
    expect(tools.find((t) => t.name === "aim_list_campaigns")?.annotations?.readOnlyHint).toBe(true);
  });

  it("status starts in test mode", async () => {
    const { data } = await call("aim_status");
    expect(data.account).toBe("@ava.tzvetkova");
    expect(data.mode).toMatch(/ТЕСТОВ/);
    expect(data.chatgptInstagramWrites).toBe(false);
  });

  it("creates an inactive campaign for one Reel", async () => {
    const { data, isError } = await call("aim_create_campaign", { name: "Тест Лозенец", mediaIds: ["1789"] });
    expect(isError).toBe(false);
    expect(data.created.active).toBe(false);
    campaignId = data.created.id;
  });

  it("creates an inactive keyword rule with variants and an approved link", async () => {
    const { data, isError } = await call("aim_create_rule", {
      campaignId,
      name: "Цена",
      keywords: ["цена", "price", "цену"],
      publicReplies: ["Изпратих ви подробности в лични съобщения.", "Писах ви на лично."],
      dmMessage: "Здравейте, {username}! Ето обявата.",
      linkTitle: "Виж обявата",
      linkUrl: "https://avasolis.com/test",
    });
    expect(isError).toBe(false);
    expect(data.created.active).toBe(false);
    ruleId = data.created.id;
  });

  it("previews BG, EN and RU comments without sending", async () => {
    for (const text of ["Каква е цената?", "What is the price?", "Какая цену?"]) {
      const { data } = await call("aim_preview_comment", { text: text.replace("цената", "цена"), mediaId: "1789", username: "maria" });
      expect(data.match?.rule).toBe("Цена");
      expect(data.wouldSendNow).toBe(false);
      expect(data.privateMessage).toContain("maria");
    }
    const none = await call("aim_preview_comment", { text: "Красиво!", mediaId: "1789" });
    expect(none.data.match).toBeNull();
  });

  it("edits the rule", async () => {
    await call("aim_update_rule", { ruleId, keywords: ["цена", "price", "цену", "колко"] });
    const { data } = await call("aim_list_campaigns");
    expect(data[0].rules[0].keywords).toContain("колко");
    expect(data[0].rules[0].active).toBe(false);
  });

  it("activates and deactivates rule and campaign", async () => {
    await call("aim_set_rule_active", { ruleId, active: true });
    await call("aim_set_campaign_active", { campaignId, active: true });
    let { data } = await call("aim_list_campaigns");
    expect(data[0].active).toBe(true);
    expect(data[0].rules[0].active).toBe(true);
    await call("aim_set_rule_active", { ruleId, active: false });
    await call("aim_set_campaign_active", { campaignId, active: false });
    ({ data } = await call("aim_list_campaigns"));
    expect(data[0].active).toBe(false);
    expect(data[0].rules[0].active).toBe(false);
  });

  it("refuses invalid input with auto-dm's own validation", async () => {
    const r = await call("aim_create_rule", { campaignId, name: "x", keywords: ["a"], dmMessage: "" });
    expect(r.isError).toBe(true);
  });

  it("emergency stop turns everything off and keeps the rules", async () => {
    await call("aim_emergency_stop");
    expect(await getAutodmEnabled()).toBe(false);
    expect((await getAimSettings()).mode).toBe("test");
    const { data } = await call("aim_list_campaigns");
    expect(data.length).toBe(1);
    const log = await call("aim_audit_log");
    expect(log.data.map((x: { action: string }) => x.action)).toContain("emergency_stop");
  });
});

describe("Story / DM rules, test mode and duplicate prevention", () => {
  it("creates, previews and activates a Story reply rule", async () => {
    const c = await call("aim_create_message_rule", {
      name: "Отговор на Story",
      trigger: "story_reply",
      matchMode: "any",
      replies: ["Благодаря, {username}! Ще ви пиша лично."],
    });
    expect(c.data.active).toBe(false);
    const p = await call("aim_preview_message", { text: "🔥", trigger: "story_reply", username: "ivan" });
    expect(p.data.reply).toContain("ivan");
    await call("aim_set_message_rule_active", { id: c.data.created, active: true });
  });

  function fakeCtx(sent: unknown[]) {
    const now = new Date().toISOString();
    return {
      getUserId: async () => "OWNER",
      client: {
        get: async (path: string) => {
          if (path === "/me/conversations") return { data: [{ id: "c1" }] };
          return {
            messages: {
              data: [
                { id: "m1", created_time: now, from: { id: "U1", username: "client1" }, message: "Хареса ми, каква е цената?", story: { reply_to: { id: "s" } } },
                { id: "m2", created_time: now, from: { id: "U2", username: "tester1" }, message: "wow", story: { reply_to: { id: "s" } } },
              ],
            },
          };
        },
        request: async (_p: string, o: unknown) => {
          sent.push(o);
          return {};
        },
      },
    } as never;
  }

  it("in test mode only drafts are created, testers excepted, and nothing repeats", async () => {
    await setAimSetting("testers", ["tester1"]);
    const sent: unknown[] = [];
    const first = await processMessages(fakeCtx(sent), await getAimSettings());
    expect(first.prepared).toBe(2);
    expect(sent.length).toBe(1); // only the tester
    const second = await processMessages(fakeCtx(sent), await getAimSettings());
    expect(second.prepared).toBe(0);
    expect(sent.length).toBe(1);
    const drafts = await q(sql`select recipient from aim_outbox where status = 'draft'`);
    expect(drafts.map((d) => d.recipient)).toEqual(["client1"]);
    const leads = await q(sql`select intents, source from aim_leads`);
    expect(leads.length).toBe(1); // the price question became a lead
  });
});

describe("Leads, publishing queue", () => {
  it("classifies languages and intents", () => {
    expect(detectLanguage("Здравейте, колко струва?")).toBe("bg");
    expect(detectLanguage("Здравствуйте, сколько стоит квартира?")).toBe("ru");
    expect(detectLanguage("Is it still available?")).toBe("en");
    expect(classifyIntents("Искам да продам апартамента си")).toContain("sell");
    expect(classifyIntents("Търся под наем")).toContain("rent");
    expect(classifyIntents("Може ли оглед в събота?")).toContain("viewing");
    expect(classifyIntents("Хочу инвестировать")).toContain("investment");
  });

  it("does not store phone numbers in lead notes", async () => {
    const [lead] = await q<{ id: string }>(sql`select id from aim_leads limit 1`);
    const r = await call("aim_update_lead", { id: lead.id, note: "тел 0888 123 456" });
    expect(r.isError).toBe(true);
    const ok = await call("aim_update_lead", { id: lead.id, status: "contacted", propertyRef: "AS-101" });
    expect(ok.isError).toBe(false);
  });

  it("drafts, approves and cancels a scheduled post", async () => {
    const d = await call("aim_schedule_post", { kind: "image", mediaUrls: ["https://avasolis.com/a.jpg"], caption: "Тест", publishAt: "2026-12-20T18:30:00+02:00" });
    expect(d.data.status).toBe("draft");
    expect((await call("aim_approve_post", { id: d.data.draft })).isError).toBe(false);
    expect((await call("aim_cancel_post", { id: d.data.draft })).isError).toBe(false);
  });
});

describe("OAuth: only @ava.tzvetkova can connect ChatGPT", () => {
  const verifier = "v".repeat(50);
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  let clientId = "";

  it("accepts Claude's connector callback", async () => {
    const r = await oauth.register(new Request("https://x/oauth/register", { method: "POST", body: JSON.stringify({ redirect_uris: ["https://claude.ai/api/mcp/auth_callback"] }) }));
    expect(r.status).toBe(201);
  });

  it("refuses redirect URIs outside ChatGPT", async () => {
    const r = await oauth.register(new Request("https://x/oauth/register", { method: "POST", body: JSON.stringify({ redirect_uris: ["https://evil.example/cb"] }) }));
    expect(r.status).toBe(400);
  });

  async function loginAs(username: string) {
    const reg = await oauth.register(
      new Request("https://x/oauth/register", { method: "POST", body: JSON.stringify({ redirect_uris: ["https://chatgpt.com/connector_platform_oauth_redirect"] }) }),
    );
    clientId = ((await reg.json()) as { client_id: string }).client_id;
    const auth = await oauth.authorize(
      new URL(
        `https://x/oauth/authorize?response_type=code&client_id=${clientId}&redirect_uri=${encodeURIComponent("https://chatgpt.com/connector_platform_oauth_redirect")}&code_challenge=${challenge}&code_challenge_method=S256&state=abc`,
      ),
    );
    const fb = new URL(auth.headers.get("location")!);
    expect(fb.hostname).toBe("www.facebook.com");
    expect(fb.searchParams.get("config_id")).toBe("4476674442642690");
    expect(fb.searchParams.get("redirect_uri")).toMatch(/\/oauth\/facebook-callback$/);
    const fakeFetch = (async (u: string) => {
      const url = String(u);
      if (url.includes("/oauth/access_token")) return new Response(JSON.stringify({ access_token: "BISU" }));
      if (url.includes("/me/assigned_instagram_accounts"))
        return new Response(JSON.stringify({ data: [{ id: "17840000000000001", username }] }));
      return new Response(JSON.stringify({}), { status: 404 });
    }) as typeof fetch;
    return oauth.facebookCallback(new URL(`https://x/oauth/facebook-callback?code=fbcode&state=${fb.searchParams.get("state")}`), fakeFetch);
  }

  it("denies a login that does not share @ava.tzvetkova", async () => {
    const r = await loginAs("someone.else");
    expect(r.status).toBe(403);
  });

  it("owner login gives a code, PKCE token exchange works, bearer is accepted, refresh rotates", async () => {
    const cb = await loginAs("ava.tzvetkova");
    expect(cb.status).toBe(302);
    const back = new URL(cb.headers.get("location")!);
    expect(back.searchParams.get("state")).toBe("abc");
    const code = back.searchParams.get("code")!;
    const bad = await oauth.token(new Request("https://x/oauth/token", { method: "POST", body: new URLSearchParams({ grant_type: "authorization_code", code, client_id: clientId, code_verifier: "wrong" }) }));
    expect(bad.status).toBe(400);
    // code is single-use: after a failed attempt it is consumed, so log in again
    const cb2 = await loginAs("ava.tzvetkova");
    const code2 = new URL(cb2.headers.get("location")!).searchParams.get("code")!;
    const tok = await oauth.token(new Request("https://x/oauth/token", { method: "POST", body: new URLSearchParams({ grant_type: "authorization_code", code: code2, client_id: clientId, code_verifier: verifier }) }));
    const t = (await tok.json()) as { access_token: string; refresh_token: string };
    expect(t.access_token).toBeTruthy();
    expect(await oauth.requireBearer(new Request("https://x/mcp", { headers: { authorization: `Bearer ${t.access_token}` } }))).toBeNull();
    expect((await oauth.requireBearer(new Request("https://x/mcp")))?.status).toBe(401);
    const ref = await oauth.token(new Request("https://x/oauth/token", { method: "POST", body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: t.refresh_token, client_id: clientId }) }));
    expect(ref.status).toBe(200);
    const reuse = await oauth.token(new Request("https://x/oauth/token", { method: "POST", body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: t.refresh_token, client_id: clientId }) }));
    expect(reuse.status).toBe(400);
  });
});

describe("database safety", () => {
  it("enables row level security on every aim_ table", async () => {
    const r = await db().execute(
      sql`select relname, relrowsecurity from pg_class where relname like 'aim\_%' and relkind = 'r'`,
    );
    const rows = ((r as { rows?: unknown[] }).rows ?? (r as unknown[])) as { relname: string; relrowsecurity: boolean }[];
    expect(rows.length).toBe(14);
    expect(rows.filter((x) => !x.relrowsecurity).map((x) => x.relname)).toEqual([]);
  });
});

describe("safe defaults", () => {
  it("keeps auto-dm sending switched off until it is turned on on purpose", async () => {
    await db().execute(sql`delete from settings where key = 'processing.enabled'`);
    await db().execute(sql`insert into settings (key, value) values ('processing.enabled', '{"v": true}'::jsonb)`);
    // an explicit choice survives a later ensureSchema run
    const { ensureSchemaForTests } = await import("../src/schema");
    await ensureSchemaForTests();
    expect(await getAutodmEnabled()).toBe(true);
    await db().execute(sql`delete from settings where key = 'processing.enabled'`);
    await ensureSchemaForTests();
    expect(await getAutodmEnabled()).toBe(false);
  });
});

describe("Unified Login transport", () => {
  it("sends instagram-mcp calls to graph.facebook.com with the account id instead of /me", async () => {
    const { FacebookGraphClient } = await import("../src/graphClient");
    const { TokenStore } = await import("@ig/instagram/token");
    const seen: string[] = [];
    const tokens = { getToken: async () => "BISU" } as unknown as InstanceType<typeof TokenStore>;
    const c = new FacebookGraphClient(tokens, "v25.0", "178400", (async (u: string, init?: RequestInit) => {
      seen.push(String(u));
      expect((init?.headers as Record<string, string>).Authorization).toBe("Bearer BISU");
      return new Response(JSON.stringify({ id: "178400", data: [] }));
    }) as typeof fetch);
    await c.get("/me", { fields: "user_id,username,account_type,followers_count" });
    await c.get("/me/conversations", { fields: "id" });
    await c.get("/1789/comments", { fields: "id,text" });
    const [me, conv, comments] = seen.map((u) => new URL(u));
    expect(me!.origin + me!.pathname).toBe("https://graph.facebook.com/v25.0/178400");
    expect(me!.searchParams.get("fields")).toBe("id,username,followers_count");
    expect(conv!.pathname).toBe("/v25.0/178400/conversations");
    expect(conv!.searchParams.get("platform")).toBe("instagram");
    expect(comments!.pathname).toBe("/v25.0/1789/comments");
  });
});

describe("setup page", () => {
  it("prefers the secret variable from Netlify over the database copy", async () => {
    const { getMetaApp } = await import("../src/settings");
    const { resetEnvForTests } = await import("../src/env");
    process.env.META_APP_SECRET = "c".repeat(32);
    resetEnvForTests();
    expect(await getMetaApp()).toEqual({ appId: "2615438545598536", appSecret: "c".repeat(32) });
    delete process.env.META_APP_SECRET;
    resetEnvForTests();
    expect((await getMetaApp())?.appSecret).toBe("app-secret");
  });

  it("never refreshes a token that does not expire", async () => {
    const { runDaily } = await import("../src/jobs");
    expect(await runDaily()).toEqual({ skipped: "token does not expire" });
  });
});

describe("comment rules by polling (no webhooks, no browser)", () => {
  it("replies publicly once, only to testers in test mode, only when everything is switched on", async () => {
    const { processCommentRules } = await import("../src/jobs");
    const { setAutodmEnabled } = await import("../src/settings");
    const [camp] = await db()
      .insert(schema.campaigns)
      .values({ name: "test", mediaIds: ["900"], isActive: true })
      .returning();
    const [rule] = await db()
      .insert(schema.rules)
      .values({ campaignId: camp.id, name: "t", keywords: ["тест2027"], matchMode: "word", publicReplies: ["Благодаря! 🙌"], dmMessage: "", isActive: true })
      .returning();
    const now = new Date().toISOString();
    const comments = [
      { id: "c1", text: "тест2027", timestamp: now, from: { id: "u1", username: "friend.one" } },
      { id: "c2", text: "тест2027", timestamp: now, from: { id: "u2", username: "stranger" } },
      { id: "c3", text: "тест2027", timestamp: now, from: { id: "17840000000000001", username: "ava.tzvetkova" } },
    ];
    const posted: Array<{ path: string; body: unknown }> = [];
    const ctx = {
      getUserId: async () => "17840000000000001",
      client: {
        get: async () => ({ data: comments }),
        request: async (path: string, o: { body: unknown }) => {
          posted.push({ path, body: o.body });
          return { id: "r1" };
        },
      },
    } as never;
    await setAimSetting("testers", ["friend.one"]);
    await setAimSetting("mode", "test");
    await setAutodmEnabled(false);
    expect(await processCommentRules(ctx, await getAimSettings(), "ava.tzvetkova")).toEqual({ skipped: "master switch off" });
    await setAutodmEnabled(true);
    const r = await processCommentRules(ctx, await getAimSettings(), "ava.tzvetkova");
    expect(r).toMatchObject({ sent: 1 });
    expect(posted).toEqual([{ path: "/c1/replies", body: { message: "Благодаря! 🙌" } }]);
    await processCommentRules(ctx, await getAimSettings(), "ava.tzvetkova");
    expect(posted.length).toBe(1); // never twice
    const rows = await q(sql`select recipient, status from aim_outbox where kind = 'comment_reply'`);
    expect(rows).toEqual([{ recipient: "friend.one", status: "sent" }]);
    await db().update(schema.rules).set({ isActive: false }).where(sql`id = ${rule.id}`);
    await setAutodmEnabled(false);
  });

  it("sends the private message for a matching comment, once, and the public reply only after it", async () => {
    const { processCommentRules } = await import("../src/jobs");
    const { setAutodmEnabled } = await import("../src/settings");
    const [camp] = await db().insert(schema.campaigns).values({ name: "dm", mediaIds: ["901"], isActive: true }).returning();
    const [rule] = await db()
      .insert(schema.rules)
      .values({ campaignId: camp.id, name: "dm", keywords: ["анализ"], matchMode: "word", publicReplies: [], dmMessage: "Статията: https://example.com/a", isActive: true })
      .returning();
    const at = new Date().toISOString();
    let comments = [
      { id: "d1", text: "АНАЛИЗ", timestamp: at, from: { id: "u1", username: "friend.one" } },
      { id: "d2", text: "хубаво", timestamp: at, from: { id: "u2", username: "stranger" } },
    ];
    let fail: Error | undefined;
    const posted: Array<{ path: string; body: unknown }> = [];
    const ctx = {
      getUserId: async () => "17840000000000001",
      client: {
        get: async (path: string) => ({ data: path === "/901/comments" ? comments : [] }),
        request: async (path: string, o: { body: unknown }) => {
          if (fail) throw fail;
          posted.push({ path, body: o.body });
          return { message_id: "m1" };
        },
      },
    } as never;
    const run = async () => processCommentRules(ctx, await getAimSettings(), "ava.tzvetkova");
    const dm = (id: string) => ({
      path: "/17840000000000001/messages",
      body: { recipient: { comment_id: id }, message: { text: "Статията: https://example.com/a" } },
    });
    await setAimSetting("mode", "live");
    await setAutodmEnabled(true);
    expect(await run()).toMatchObject({ sent: 1 });
    expect(posted).toEqual([dm("d1")]);
    await run();
    comments = [{ id: "d3", text: "анализ", timestamp: at, from: { id: "u1", username: "friend.one" } }];
    await run();
    expect(posted.length).toBe(1); // never twice, also for a second comment by the same person

    await db().update(schema.rules).set({ publicReplies: ["Изпратено."] }).where(sql`id = ${rule.id}`);
    comments = [{ id: "d4", text: "анализ", timestamp: at, from: { id: "u4", username: "other" } }];
    fail = Object.assign(new Error("limit"), { status: 429 });
    expect(await run()).toMatchObject({ sent: 0 });
    expect(posted.length).toBe(1); // no public reply without the private message
    fail = undefined;
    await run(); // a rate-limited comment is tried again
    expect(posted.slice(1)).toEqual([dm("d4"), { path: "/d4/replies", body: { message: "Изпратено." } }]);

    comments = [{ id: "d5", text: "анализ", timestamp: at, from: { id: "u5", username: "third" } }];
    fail = Object.assign(new Error("not allowed"), { status: 400 });
    await run();
    fail = undefined;
    await run();
    expect(posted.length).toBe(3); // a refused message is recorded, not repeated
    expect(await q(sql`select status, error from aim_outbox where dedupe_key = 'comment_dm:d5'`)).toEqual([{ status: "failed", error: "not allowed" }]);

    await db().update(schema.rules).set({ isActive: false }).where(sql`id = ${rule.id}`);
    await setAutodmEnabled(false);
    await setAimSetting("mode", "test");
  });
});
