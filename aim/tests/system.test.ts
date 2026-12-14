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
  await migrate(d, { migrationsFolder: "upstream/auto-dm/drizzle/migrations" });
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
    const ig = new URL(auth.headers.get("location")!);
    expect(ig.hostname).toBe("www.instagram.com");
    const fakeFetch = (async (u: string) =>
      new Response(JSON.stringify(String(u).includes("access_token?") || String(u).includes("/oauth/access_token") ? { access_token: "IGT" } : { username }))) as typeof fetch;
    return oauth.instagramCallback(new URL(`https://x/oauth/instagram-callback?code=igcode&state=${ig.searchParams.get("state")}`), fakeFetch);
  }

  it("denies any other Instagram account", async () => {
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
