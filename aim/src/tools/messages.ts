import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { sql } from "drizzle-orm";
import { z } from "zod";
import { MATCH_MODES } from "@/lib/validation/rule";
import { matchComment } from "@/server/engine/match";
import { renderTemplate, pickRandom } from "@/server/engine/template";
import { db, q, textArray } from "../db";
import { audit } from "../schema";
import { ok, fail, READ, WRITE_SAFE } from "./util";

export interface MessageRule {
  id: string;
  name: string;
  trigger: "story_reply" | "story_mention" | "dm_keyword" | "faq";
  keywords: string[];
  match_mode: (typeof MATCH_MODES)[number];
  replies: string[];
  link_title: string | null;
  link_url: string | null;
  is_active: boolean;
  priority: number;
}

/** Same matcher as auto-dm, applied to direct messages and Story replies. */
export function pickMessageRule(text: string, trigger: MessageRule["trigger"], rules: MessageRule[], onlyActive = true) {
  const candidates = rules
    .filter((r) => r.trigger === trigger || (trigger === "dm_keyword" && r.trigger === "faq"))
    .filter((r) => !onlyActive || r.is_active)
    .map((r) => ({ ...r, keywords: r.keywords, matchMode: r.match_mode, priority: r.priority, isActive: true }));
  if (trigger === "story_mention") return candidates[0] ? { rule: candidates[0], keyword: "" } : null;
  const hit = matchComment(text, candidates);
  return hit ? { rule: hit.rule as MessageRule, keyword: hit.keyword } : null;
}

export function renderReply(rule: MessageRule, username: string | undefined, keyword: string): string {
  const base = renderTemplate(pickRandom(rule.replies) ?? "", { username, keyword: keyword === "*" ? "" : keyword });
  return rule.link_url ? `${base}\n${rule.link_title ? `${rule.link_title}: ` : ""}${rule.link_url}` : base;
}

export async function listMessageRules(): Promise<MessageRule[]> {
  return q<MessageRule>(sql`select * from aim_message_rules order by priority desc, created_at`);
}

export function registerMessageTools(server: McpServer) {
  server.registerTool(
    "aim_list_message_rules",
    {
      title: "Правила за съобщения, Stories и чести въпроси",
      description: "Lists rules for Story replies, Story mentions, DM keywords and FAQ answers.",
      inputSchema: {},
      annotations: READ,
    },
    async () => ok(await listMessageRules()),
  );

  server.registerTool(
    "aim_create_message_rule",
    {
      title: "Ново правило за съобщения (неактивно)",
      description:
        "Use this for Story reply automation, Story mention thanks, DM keyword answers and FAQ. Created INACTIVE. Replies may use {username}. Never put prices, commissions, contract terms or viewing confirmations in replies.",
      inputSchema: {
        name: z.string().min(1).max(80),
        trigger: z.enum(["story_reply", "story_mention", "dm_keyword", "faq"]),
        keywords: z.array(z.string().min(1).max(50)).max(50).default([]),
        matchMode: z.enum(MATCH_MODES).default("word"),
        replies: z.array(z.string().min(1).max(1000)).min(1).max(10),
        linkTitle: z.string().max(40).optional(),
        linkUrl: z.string().url().optional(),
        priority: z.number().int().default(0),
      },
      annotations: WRITE_SAFE,
    },
    async (a) => {
      if (a.trigger !== "story_mention" && a.matchMode !== "any" && a.keywords.length === 0)
        return fail("Добавете поне една ключова дума или изберете matchMode 'any'.");
      const [row] = await q<{ id: string }>(sql`
        insert into aim_message_rules (name, trigger, keywords, match_mode, replies, link_title, link_url, priority, is_active)
        values (${a.name}, ${a.trigger}, ${textArray(a.keywords)}, ${a.matchMode}, ${textArray(a.replies)}, ${a.linkTitle ?? null}, ${a.linkUrl ?? null}, ${a.priority}, false)
        returning id`);
      await audit("message_rule.create", { id: row.id, trigger: a.trigger });
      return ok({ created: row.id, active: false });
    },
  );

  server.registerTool(
    "aim_update_message_rule",
    {
      title: "Промяна на правило за съобщения",
      description: "Edit fields of a message rule; active state is not changed here.",
      inputSchema: {
        id: z.string().uuid(),
        name: z.string().min(1).max(80).optional(),
        keywords: z.array(z.string().min(1).max(50)).max(50).optional(),
        matchMode: z.enum(MATCH_MODES).optional(),
        replies: z.array(z.string().min(1).max(1000)).min(1).max(10).optional(),
        linkTitle: z.string().max(40).nullable().optional(),
        linkUrl: z.string().url().nullable().optional(),
        priority: z.number().int().optional(),
      },
      annotations: WRITE_SAFE,
    },
    async (a) => {
      const [cur] = await q<MessageRule>(sql`select * from aim_message_rules where id = ${a.id}`);
      if (!cur) return fail("Няма такова правило.");
      await db().execute(sql`update aim_message_rules set
        name = ${a.name ?? cur.name},
        keywords = ${textArray(a.keywords ?? cur.keywords)},
        match_mode = ${a.matchMode ?? cur.match_mode},
        replies = ${textArray(a.replies ?? cur.replies)},
        link_title = ${a.linkTitle === undefined ? cur.link_title : a.linkTitle},
        link_url = ${a.linkUrl === undefined ? cur.link_url : a.linkUrl},
        priority = ${a.priority ?? cur.priority},
        updated_at = now()
        where id = ${a.id}`);
      await audit("message_rule.update", { id: a.id });
      return ok({ updated: a.id });
    },
  );

  server.registerTool(
    "aim_set_message_rule_active",
    {
      title: "Включване/изключване на правило за съобщения",
      description: "Use ONLY after Ava explicitly approves activation, or asks to deactivate. Reversible.",
      inputSchema: { id: z.string().uuid(), active: z.boolean() },
      annotations: WRITE_SAFE,
    },
    async ({ id, active }) => {
      const res = await q(sql`update aim_message_rules set is_active = ${active}, updated_at = now() where id = ${id} returning id`);
      if (!res.length) return fail("Няма такова правило.");
      await audit("message_rule.active", { id, active });
      return ok({ id, active });
    },
  );

  server.registerTool(
    "aim_preview_message",
    {
      title: "Проба на съобщение или отговор на Story",
      description: "Shows which message rule would answer a given text and the exact reply. Sends nothing.",
      inputSchema: {
        text: z.string(),
        trigger: z.enum(["story_reply", "story_mention", "dm_keyword"]).default("dm_keyword"),
        username: z.string().optional(),
        includeInactive: z.boolean().default(true),
      },
      annotations: READ,
    },
    async (a) => {
      const hit = pickMessageRule(a.text, a.trigger, await listMessageRules(), !a.includeInactive);
      if (!hit) return ok({ match: null });
      return ok({ rule: hit.rule.name, active: hit.rule.is_active, reply: renderReply(hit.rule, a.username, hit.keyword), wouldSendNow: false });
    },
  );

  server.registerTool(
    "aim_outbox",
    {
      title: "Чернови и изпратени съобщения",
      description: "Messages the automation prepared. In test mode they stay as drafts for Ava to review.",
      inputSchema: { status: z.enum(["draft", "sent", "failed", "skipped"]).optional(), limit: z.number().int().max(200).default(30) },
      annotations: READ,
    },
    async ({ status, limit }) =>
      ok(
        await q(
          status
            ? sql`select kind, recipient, body, status, created_at, sent_at from aim_outbox where status = ${status} order by created_at desc limit ${limit}`
            : sql`select kind, recipient, body, status, created_at, sent_at from aim_outbox order by created_at desc limit ${limit}`,
        ),
      ),
  );
}
