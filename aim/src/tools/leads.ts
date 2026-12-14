import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { sql } from "drizzle-orm";
import { z } from "zod";
import { db, q, textArray } from "../db";
import { audit } from "../schema";
import { classifyIntents, detectLanguage } from "../classify";
import { scanComments } from "../leads";
import { instagramContext } from "../instagram";
import { env } from "../env";
import { ok, fail, READ, WRITE_SAFE } from "./util";

const INTENTS = ["buy", "sell", "rent", "valuation", "investment", "viewing", "listing"] as const;
const STATUSES = ["new", "contacted", "qualified", "viewing_requested", "closed", "not_relevant"] as const;

export function registerLeadTools(server: McpServer) {
  server.registerTool(
    "aim_classify_text",
    {
      title: "Разпознаване на език и вид запитване",
      description: "Detects BG/EN/RU and classifies a comment or message as buy, sell, rent, valuation, investment, viewing or listing enquiry.",
      inputSchema: { text: z.string() },
      annotations: READ,
    },
    async ({ text }) => ok({ language: detectLanguage(text), intents: classifyIntents(text) }),
  );

  server.registerTool(
    "aim_scan_comments",
    {
      title: "Проверка за нови и неотговорени коментари",
      description:
        "Reads recent posts and Reels, saves new enquiries as leads and lists comments without Ava's reply. Read-only towards Instagram.",
      inputSchema: { posts: z.number().int().min(1).max(30).default(12), days: z.number().int().min(1).max(60).default(14) },
      annotations: { ...READ, openWorldHint: true },
    },
    async ({ posts, days }) => {
      const ctx = await instagramContext(false);
      if (!ctx) return fail("Instagram още не е свързан.");
      return ok(await scanComments(ctx, env().OWNER_IG_USERNAME, posts, days));
    },
  );

  server.registerTool(
    "aim_list_leads",
    {
      title: "Запитвания (лийдове)",
      description: "Leads by property/post, date, interest and status. Stores only the Instagram username and a short excerpt.",
      inputSchema: {
        intent: z.enum(INTENTS).optional(),
        status: z.enum(STATUSES).optional(),
        mediaId: z.string().optional(),
        propertyRef: z.string().optional(),
        days: z.number().int().min(1).max(365).default(30),
        limit: z.number().int().min(1).max(200).default(50),
      },
      annotations: READ,
    },
    async (a) => {
      const since = new Date(Date.now() - a.days * 86_400_000).toISOString();
      const rows = await q(sql`
        select id, source, created_at, ig_username, language, intents, property_ref, media_permalink, excerpt, status, note
        from aim_leads
        where created_at >= ${since}::timestamptz
          and (${a.intent ?? null}::text is null or ${a.intent ?? null} = any(intents))
          and (${a.status ?? null}::text is null or status = ${a.status ?? null})
          and (${a.mediaId ?? null}::text is null or media_id = ${a.mediaId ?? null})
          and (${a.propertyRef ?? null}::text is null or property_ref = ${a.propertyRef ?? null})
        order by created_at desc limit ${a.limit}`);
      const byIntent = await q(sql`
        select unnest(intents) as intent, count(*)::int as n from aim_leads
        where created_at >= ${since}::timestamptz group by 1 order by 2 desc`);
      return ok({ total: rows.length, byIntent, leads: rows });
    },
  );

  server.registerTool(
    "aim_update_lead",
    {
      title: "Промяна на статус или имот на запитване",
      description: "Set status, linked property reference (e.g. listing code) or a short internal note. No phone numbers or emails.",
      inputSchema: {
        id: z.string().uuid(),
        status: z.enum(STATUSES).optional(),
        propertyRef: z.string().max(80).optional(),
        note: z.string().max(300).optional(),
      },
      annotations: WRITE_SAFE,
    },
    async (a) => {
      if (a.note && /(\+?\d[\d\s-]{7,}\d|@[\w.-]+\.[a-z]{2,})/i.test(a.note))
        return fail("Бележката съдържа телефон или имейл. Не ги съхранявам.");
      const res = await q(sql`update aim_leads set
          status = coalesce(${a.status ?? null}, status),
          property_ref = coalesce(${a.propertyRef ?? null}, property_ref),
          note = coalesce(${a.note ?? null}, note),
          updated_at = now()
        where id = ${a.id} returning id`);
      if (!res.length) return fail("Няма такова запитване.");
      await audit("lead.update", { id: a.id, status: a.status });
      return ok({ updated: a.id });
    },
  );

  server.registerTool(
    "aim_add_lead_manual",
    {
      title: "Ръчно добавяне на запитване (напр. от Facebook)",
      description: "For enquiries Ava received on Facebook or elsewhere. Classified automatically. Store no phone numbers or emails.",
      inputSchema: {
        platform: z.enum(["facebook", "instagram", "other"]).default("facebook"),
        text: z.string().min(1).max(1000),
        postRef: z.string().max(300).optional().describe("Post link or short description"),
        propertyRef: z.string().max(80).optional(),
      },
      annotations: WRITE_SAFE,
    },
    async (a) => {
      if (/(\+?\d[\d\s-]{7,}\d|[\w.-]+@[\w.-]+\.[a-z]{2,})/i.test(a.text)) return fail("Текстът съдържа телефон или имейл. Махнете ги.");
      const intents = classifyIntents(a.text);
      const ext = `manual_${a.platform}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      const rows = await q<{ id: string }>(sql`insert into aim_leads (source, external_id, media_permalink, language, intents, excerpt, property_ref, note)
        values ('dm', ${ext}, ${a.postRef ?? null}, ${detectLanguage(a.text)}, ${textArray(intents.length ? intents : ["listing"])},
                ${a.text.slice(0, 140)}, ${a.propertyRef ?? null}, ${a.platform})
        returning id`);
      return ok({ id: rows[0].id, intents, platform: a.platform });
    },
  );

  server.registerTool(
    "aim_forget_lead",
    {
      title: "Изтриване на данните на едно запитване",
      description: "Privacy: removes a single lead when the person asks for their data to be deleted. Use only on Ava's explicit request.",
      inputSchema: { id: z.string().uuid() },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async ({ id }) => {
      await db().execute(sql`delete from aim_leads where id = ${id}`);
      await audit("lead.forget", { id });
      return ok({ deleted: id });
    },
  );
}
