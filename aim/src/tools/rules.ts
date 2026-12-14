import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { and, asc, desc, eq, gte, sql } from "drizzle-orm";
import { z } from "zod";
import { campaignSchema } from "@/lib/validation/campaign";
import { ruleSchema, MATCH_MODES } from "@/lib/validation/rule";
import { campaignsForMedia, pickMatch } from "@/server/engine/pick";
import { renderTemplate, pickRandom } from "@/server/engine/template";
import { templateKeyword } from "@/server/engine/match";
import { autodm, db } from "../db";
import { audit } from "../schema";
import { ownerAccount } from "../instagram";
import { ok, fail, READ, WRITE_SAFE } from "./util";

/**
 * Comment automation (auto-dm campaigns and rules) managed from ChatGPT. Validation is auto-dm's own
 * (ruleSchema, campaignSchema), so a rule created here is exactly what auto-dm's dashboard would create.
 * Everything created from ChatGPT starts INACTIVE; activation is a separate, explicit step.
 */
export function registerRuleTools(server: McpServer) {
  const { campaigns, rules, deliveries } = autodm;

  server.registerTool(
    "aim_list_campaigns",
    {
      title: "Списък с кампании за коментари",
      description:
        "Use this when Ava asks which comment automations exist. Lists auto-dm campaigns with their rules, keywords and active state.",
      inputSchema: {},
      annotations: READ,
    },
    async () => {
      const cs = await db().select().from(campaigns).orderBy(desc(campaigns.createdAt));
      const rs = await db().select().from(rules).orderBy(desc(rules.priority), asc(rules.createdAt));
      return ok(
        cs.map((c: typeof campaigns.$inferSelect) => ({
          id: c.id,
          name: c.name,
          active: c.isActive,
          target: c.mediaIds?.length ? { mediaIds: c.mediaIds, permalink: c.mediaPermalink } : "всички публикации",
          startsAt: c.startsAt,
          endsAt: c.endsAt,
          rules: rs
            .filter((r: typeof rules.$inferSelect) => r.campaignId === c.id)
            .map((r: typeof rules.$inferSelect) => ({
              id: r.id,
              name: r.name,
              active: r.isActive,
              keywords: r.keywords,
              matchMode: r.matchMode,
              publicReplies: r.publicReplies,
              dmMessage: r.dmMessage,
              link: r.dmButtonUrl ? { title: r.dmButtonTitle, url: r.dmButtonUrl } : null,
              oncePerUser: r.oncePerUser,
              priority: r.priority,
            })),
        })),
      );
    },
  );

  server.registerTool(
    "aim_create_campaign",
    {
      title: "Нова кампания (неактивна)",
      description:
        "Use this to create a comment campaign for specific posts/Reels (mediaIds) or for all posts. It is always created INACTIVE; activate it later with aim_set_campaign_active after Ava approves.",
      inputSchema: {
        name: z.string().describe("Short name, e.g. 'Апартамент Лозенец Reel'"),
        description: z.string().optional(),
        mediaIds: z.array(z.string()).optional().describe("Instagram media ids; omit for all posts"),
        mediaPermalink: z.string().url().optional(),
        startsAt: z.string().optional().describe("ISO date-time with offset"),
        endsAt: z.string().optional().describe("ISO date-time with offset"),
      },
      annotations: WRITE_SAFE,
    },
    async (a) => {
      const parsed = campaignSchema.safeParse({
        name: a.name,
        description: a.description ?? "",
        target: a.mediaIds?.length ? "media" : "all",
        mediaIds: a.mediaIds ?? [],
        mediaPermalink: a.mediaPermalink ?? "",
        isActive: false,
        startsAt: a.startsAt ?? null,
        endsAt: a.endsAt ?? null,
      });
      if (!parsed.success) return fail(parsed.error.issues.map((i) => i.message).join("; "));
      const d = parsed.data;
      const owner = await ownerAccount().catch(() => undefined);
      const media = d.target === "media" && d.mediaIds.length > 0;
      const [row] = await db()
        .insert(campaigns)
        .values({
          name: d.name,
          description: d.description || null,
          mediaIds: media ? d.mediaIds : null,
          mediaId: media ? d.mediaIds[0] : null,
          mediaPermalink: media ? d.mediaPermalink || null : null,
          isActive: false,
          startsAt: d.startsAt,
          endsAt: d.endsAt,
          accountId: owner?.account.rowId ?? null,
        })
        .returning();
      await audit("campaign.create", { id: row.id, name: row.name });
      return ok({ created: { id: row.id, name: row.name, active: false }, next: "Добавете правила с aim_create_rule." });
    },
  );

  const ruleInput = {
    name: z.string(),
    keywords: z.array(z.string()).default([]).describe("Keywords in BG/EN/RU, e.g. ['цена','price','цена?']"),
    matchMode: z.enum(MATCH_MODES).default("word"),
    publicReplies: z.array(z.string()).default([]).describe("Several natural public reply variants; one is picked at random"),
    dmMessage: z.string().describe("Private message; may use {username} and {keyword}"),
    linkTitle: z.string().optional().describe("Button text, max 20 characters"),
    linkUrl: z.string().url().optional().describe("Approved link, e.g. the listing on avasolis.com"),
    oncePerUser: z.boolean().default(true),
    priority: z.number().int().default(0),
  };

  server.registerTool(
    "aim_create_rule",
    {
      title: "Ново правило (неактивно)",
      description:
        "Use this to add a keyword rule to a campaign: public reply variants + private message + optional approved link. Created INACTIVE.",
      inputSchema: { campaignId: z.string().uuid(), ...ruleInput },
      annotations: WRITE_SAFE,
    },
    async (a) => {
      const parsed = ruleSchema.safeParse({
        name: a.name,
        keywords: a.keywords,
        matchMode: a.matchMode,
        publicReplies: a.publicReplies,
        dmMessage: a.dmMessage,
        dmButtonTitle: a.linkTitle ?? null,
        dmButtonUrl: a.linkUrl ?? null,
        oncePerUser: a.oncePerUser,
        followGateEnabled: false,
        priority: a.priority,
        isActive: false,
      });
      if (!parsed.success) return fail(parsed.error.issues.map((i) => i.message).join("; "));
      const exists = await db().select({ id: campaigns.id }).from(campaigns).where(eq(campaigns.id, a.campaignId));
      if (!exists.length) return fail("Няма такава кампания.");
      const [row] = await db()
        .insert(rules)
        .values({ ...parsed.data, campaignId: a.campaignId, isActive: false })
        .returning();
      await audit("rule.create", { id: row.id, campaignId: a.campaignId, name: row.name });
      return ok({ created: { id: row.id, name: row.name, active: false } });
    },
  );

  server.registerTool(
    "aim_update_rule",
    {
      title: "Промяна на правило",
      description: "Use this to edit an existing rule. Only the given fields change. The active state is not changed here.",
      inputSchema: {
        ruleId: z.string().uuid(),
        name: z.string().optional(),
        keywords: z.array(z.string()).optional(),
        matchMode: z.enum(MATCH_MODES).optional(),
        publicReplies: z.array(z.string()).optional(),
        dmMessage: z.string().optional(),
        linkTitle: z.string().nullable().optional(),
        linkUrl: z.string().url().nullable().optional(),
        oncePerUser: z.boolean().optional(),
        priority: z.number().int().optional(),
      },
      annotations: WRITE_SAFE,
    },
    async (a) => {
      const [cur] = await db().select().from(rules).where(eq(rules.id, a.ruleId));
      if (!cur) return fail("Няма такова правило.");
      const merged = {
        name: a.name ?? cur.name,
        keywords: a.keywords ?? cur.keywords,
        matchMode: a.matchMode ?? cur.matchMode,
        publicReplies: a.publicReplies ?? cur.publicReplies,
        dmMessage: a.dmMessage ?? cur.dmMessage,
        dmButtonTitle: a.linkTitle === undefined ? cur.dmButtonTitle : a.linkTitle,
        dmButtonUrl: a.linkUrl === undefined ? cur.dmButtonUrl : a.linkUrl,
        oncePerUser: a.oncePerUser ?? cur.oncePerUser,
        followGateEnabled: cur.followGateEnabled,
        followGateMessage: cur.followGateMessage,
        followGateButtonTitle: cur.followGateButtonTitle,
        followGateRetryMessage: cur.followGateRetryMessage,
        priority: a.priority ?? cur.priority,
        isActive: cur.isActive,
      };
      const parsed = ruleSchema.safeParse(merged);
      if (!parsed.success) return fail(parsed.error.issues.map((i) => i.message).join("; "));
      await db().update(rules).set({ ...parsed.data, updatedAt: new Date() }).where(eq(rules.id, a.ruleId));
      await audit("rule.update", { id: a.ruleId, fields: Object.keys(a).filter((k) => k !== "ruleId") });
      return ok({ updated: a.ruleId });
    },
  );

  server.registerTool(
    "aim_set_rule_active",
    {
      title: "Включване/изключване на правило",
      description:
        "Use this ONLY after Ava explicitly approves activating, or asks to deactivate, a specific rule. Reversible.",
      inputSchema: { ruleId: z.string().uuid(), active: z.boolean() },
      annotations: WRITE_SAFE,
    },
    async ({ ruleId, active }) => {
      const res = await db().update(rules).set({ isActive: active, updatedAt: new Date() }).where(eq(rules.id, ruleId)).returning();
      if (!res.length) return fail("Няма такова правило.");
      await audit("rule.active", { id: ruleId, active });
      return ok({ ruleId, active });
    },
  );

  server.registerTool(
    "aim_set_campaign_active",
    {
      title: "Включване/изключване на кампания",
      description: "Use this ONLY after Ava explicitly approves activating, or asks to deactivate, a campaign. Reversible.",
      inputSchema: { campaignId: z.string().uuid(), active: z.boolean() },
      annotations: WRITE_SAFE,
    },
    async ({ campaignId, active }) => {
      const res = await db()
        .update(campaigns)
        .set({ isActive: active, updatedAt: new Date() })
        .where(eq(campaigns.id, campaignId))
        .returning();
      if (!res.length) return fail("Няма такава кампания.");
      await audit("campaign.active", { id: campaignId, active });
      return ok({ campaignId, active });
    },
  );

  server.registerTool(
    "aim_preview_comment",
    {
      title: "Проба: какво би станало с този коментар",
      description:
        "Use this to test rules safely: given a comment text (and optionally a mediaId), shows which rule would fire and the exact reply and message. Sends nothing. Set includeInactive to test drafts.",
      inputSchema: {
        text: z.string(),
        mediaId: z.string().optional(),
        username: z.string().optional(),
        includeInactive: z.boolean().default(true),
      },
      annotations: READ,
    },
    async (a) => {
      const cs = await db().select().from(campaigns);
      const rs = await db().select().from(rules);
      const all = cs
        .filter((c: typeof campaigns.$inferSelect) => a.includeInactive || c.isActive)
        .map((c: typeof campaigns.$inferSelect) => ({
          campaign: c,
          rules: rs
            .filter((r: typeof rules.$inferSelect) => r.campaignId === c.id)
            .map((r: typeof rules.$inferSelect) => (a.includeInactive ? { ...r, isActive: true } : r)),
        }));
      const hit = pickMatch(a.text, campaignsForMedia(all, a.mediaId ?? null));
      if (!hit) return ok({ match: null, note: "Нито едно правило не съвпада. Нищо няма да бъде изпратено." });
      const vars = { username: a.username ?? "потребител", keyword: templateKeyword(hit.keyword) };
      const reply = pickRandom(hit.rule.publicReplies);
      return ok({
        match: { campaign: hit.campaign.name, rule: hit.rule.name, keyword: hit.keyword },
        publicReply: reply ? renderTemplate(reply, vars) : null,
        privateMessage: renderTemplate(hit.rule.dmMessage, vars),
        link: hit.rule.dmButtonUrl ? { title: hit.rule.dmButtonTitle, url: hit.rule.dmButtonUrl } : null,
        wouldSendNow: false,
      });
    },
  );

  server.registerTool(
    "aim_automation_activity",
    {
      title: "Активност на автоматизацията",
      description: "Use this to see recent comment deliveries handled by auto-dm: sent, skipped, failed, and why.",
      inputSchema: { days: z.number().int().min(1).max(90).default(7) },
      annotations: READ,
    },
    async ({ days }) => {
      const since = new Date(Date.now() - days * 86_400_000);
      const rows = await db()
        .select({
          at: deliveries.createdAt,
          status: deliveries.status,
          reason: deliveries.skipReason,
          keyword: deliveries.matchedKeyword,
          reply: deliveries.publicReplyStatus,
          dm: deliveries.dmStatus,
          mediaId: deliveries.mediaId,
        })
        .from(deliveries)
        .where(and(gte(deliveries.createdAt, since)))
        .orderBy(desc(deliveries.createdAt))
        .limit(200);
      const summary = await db()
        .select({ status: deliveries.status, n: sql<number>`count(*)::int` })
        .from(deliveries)
        .where(gte(deliveries.createdAt, since))
        .groupBy(deliveries.status);
      return ok({ summary, recent: rows });
    },
  );
}
