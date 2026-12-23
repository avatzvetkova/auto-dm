import { sql } from "drizzle-orm";
import { createContainer, publishContainer, waitForContainer } from "@ig/instagram/publish";
import type { ToolContext } from "@ig/tools/context";
import { autodm, db, q } from "./db";
import { audit, countRun, ensureSchema } from "./schema";
import { env } from "./env";
import { getAimSettings, getAutodmEnabled, type AimSettings } from "./settings";
import { campaignMediaIds, campaignsForMedia, pickMatch } from "@/server/engine/pick";
import { pickRandom, renderTemplate } from "@/server/engine/template";
import { templateKeyword } from "@/server/engine/match";
import { instagramContext, ownerAccount } from "./instagram";
import { scanComments, upsertLead } from "./leads";
import { listMessageRules, pickMessageRule, renderReply } from "./tools/messages";
import { buildReport } from "./reports";

/* ----------------------------- scheduled posts ----------------------------- */

export async function publishDuePosts(ctx: ToolContext, settings: AimSettings) {
  const due = await q<{ id: string; kind: string; media_urls: string[]; caption: string | null }>(sql`
    select id, kind, media_urls, caption from aim_scheduled_posts
    where status = 'approved' and publish_at <= now() order by publish_at limit 3`);
  const out = [];
  for (const p of due) {
    if (settings.mode !== "live") {
      out.push({ id: p.id, skipped: "тестов режим" });
      continue;
    }
    try {
      const igId = await ctx.getUserId();
      let container: string;
      if (p.kind === "carousel") {
        const children = [];
        for (const u of p.media_urls) {
          const isVideo = /\.(mp4|mov)(\?|$)/i.test(u);
          const child = await createContainer(ctx.client, igId, isVideo ? { is_carousel_item: true, media_type: "VIDEO", video_url: u } : { is_carousel_item: true, image_url: u });
          await waitForContainer(ctx.client, child, { waitSeconds: 20 });
          children.push(child);
        }
        container = await createContainer(ctx.client, igId, { media_type: "CAROUSEL", children: children.join(","), caption: p.caption ?? undefined });
      } else if (p.kind === "reel") {
        container = await createContainer(ctx.client, igId, { media_type: "REELS", video_url: p.media_urls[0], caption: p.caption ?? undefined });
      } else if (p.kind === "story") {
        const isVideo = /\.(mp4|mov)(\?|$)/i.test(p.media_urls[0]);
        container = await createContainer(ctx.client, igId, isVideo ? { media_type: "STORIES", video_url: p.media_urls[0] } : { media_type: "STORIES", image_url: p.media_urls[0] });
      } else {
        container = await createContainer(ctx.client, igId, { image_url: p.media_urls[0], caption: p.caption ?? undefined });
      }
      const { ready } = await waitForContainer(ctx.client, container, { waitSeconds: 20 });
      if (!ready) {
        out.push({ id: p.id, pending: container }); // retried on the next run (container is valid 24h)
        continue;
      }
      const res = await publishContainer(ctx.client, igId, container);
      const mediaId = res.status === "published" ? res.media_id : null;
      await db().execute(sql`update aim_scheduled_posts set status='published', published_media_id=${mediaId}, updated_at=now() where id=${p.id}`);
      await audit("post.published", { id: p.id, mediaId });
      out.push({ id: p.id, published: mediaId });
    } catch (e) {
      const msg = e instanceof Error ? e.message.slice(0, 300) : String(e);
      await db().execute(sql`update aim_scheduled_posts set status='failed', error=${msg}, updated_at=now() where id=${p.id}`);
      out.push({ id: p.id, failed: msg });
    }
  }
  return out;
}

/* ---------------------- Story replies, mentions, DM/FAQ ---------------------- */

interface IgMessage {
  id: string;
  created_time: string;
  from?: { id: string; username?: string };
  message?: string;
  story?: { reply_to?: { link?: string; id?: string }; mention?: { link?: string; id?: string } };
}

export async function processMessages(ctx: ToolContext, settings: AimSettings) {
  const rules = await listMessageRules();
  const igId = await ctx.getUserId();
  const convs = await ctx.client.get<{ data: Array<{ id: string }> }>("/me/conversations", { platform: "instagram", fields: "id,updated_time", limit: 15 });
  let prepared = 0;
  let sent = 0;
  for (const c of convs.data ?? []) {
    const msgs = await ctx.client.get<{ messages?: { data: IgMessage[] } }>(`/${c.id}`, {
      fields: "messages.limit(5){id,created_time,from,message,story}",
    });
    for (const m of msgs.messages?.data ?? []) {
      if (!m.from || m.from.id === igId) continue;
      // Meta's 24-hour messaging window.
      if (Date.now() - Date.parse(m.created_time) > 23.5 * 3600_000) continue;
      const text = m.message ?? "";
      const trigger = m.story?.mention ? "story_mention" : m.story?.reply_to ? "story_reply" : "dm_keyword";
      await upsertLead({ source: trigger === "dm_keyword" ? "dm" : "story", externalId: m.id, text, username: m.from.username });
      const hit = pickMessageRule(text, trigger, rules, true);
      if (!hit) continue;
      const body = renderReply(hit.rule, m.from.username, hit.keyword);
      const inserted = await q<{ id: string }>(sql`
        insert into aim_outbox (kind, dedupe_key, recipient, body, rule_id)
        values (${trigger}, ${`msg:${m.id}`}, ${m.from.username ?? m.from.id}, ${body}, ${hit.rule.id})
        on conflict (dedupe_key) do nothing returning id`);
      if (!inserted.length) continue; // already handled: no duplicates
      prepared++;
      const isTester = settings.testers.includes((m.from.username ?? "").toLowerCase());
      if (settings.mode === "live" || isTester) {
        try {
          await ctx.client.request(`/${igId}/messages`, { method: "POST", body: { recipient: { id: m.from.id }, message: { text: body.slice(0, 990) } } });
          await db().execute(sql`update aim_outbox set status='sent', sent_at=now() where id=${inserted[0].id}`);
          sent++;
        } catch (e) {
          await db().execute(sql`update aim_outbox set status='failed', error=${e instanceof Error ? e.message.slice(0, 300) : "error"} where id=${inserted[0].id}`);
        }
      }
    }
  }
  return { prepared, sent };
}

/* ------------------------ comment rules (no webhooks) ------------------------ */

interface IgComment {
  id: string;
  text?: string;
  timestamp: string;
  username?: string;
  from?: { id: string; username?: string };
}

/**
 * Applies ACTIVE auto-dm comment rules by polling, so replies go out without Meta webhooks and
 * without a browser. A rule sends its private message (Meta's Private Reply, one per comment) and
 * then its public reply, if it has one. The public reply waits for the private message, because it
 * usually announces it. Guards, in order: auto-dm master switch on, campaign and rule active,
 * comment younger than 7 days, not our own, test mode sends only to testers, once per user per
 * rule, once per comment (aim_outbox dedupe), at most MAX_COMMENT_SENDS comments per run. Every
 * outcome, including Meta's exact error, is written to aim_outbox and aim_audit.
 */
const MAX_COMMENT_SENDS = 8;

/** Rate-limit answers mean nothing was delivered, so the comment may be tried again next run. */
function isRateLimit(e: unknown): boolean {
  const { status, code } = (e ?? {}) as { status?: number; code?: number };
  return status === 429 || (code !== undefined && [4, 17, 32, 613].includes(code));
}

/** Sends one outgoing item at most once. Returns "sent", "failed" or "handled" (seen before). */
async function sendOnce(
  item: { kind: "comment_dm" | "comment_reply"; key: string; recipient: string; body: string; ruleId: string },
  send: () => Promise<{ id?: string; message_id?: string }>,
  detail: Record<string, unknown>,
): Promise<"sent" | "failed" | "handled"> {
  const inserted = await q<{ id: string }>(sql`
    insert into aim_outbox (kind, dedupe_key, recipient, body, rule_id)
    values (${item.kind}, ${item.key}, ${item.recipient}, ${item.body}, ${item.ruleId})
    on conflict (dedupe_key) do nothing returning id`);
  if (!inserted.length) return "handled";
  const rowId = inserted[0].id;
  const action = item.kind === "comment_dm" ? "comment.auto_dm" : "comment.auto_reply";
  let res: { id?: string; message_id?: string };
  try {
    res = await send();
  } catch (e) {
    const msg = e instanceof Error ? e.message.slice(0, 300) : String(e);
    if (isRateLimit(e)) await db().execute(sql`delete from aim_outbox where id=${rowId}`);
    else await db().execute(sql`update aim_outbox set status='failed', error=${msg} where id=${rowId}`);
    await audit(`${action}_failed`, { ...detail, ruleId: item.ruleId, error: msg });
    return "failed";
  }
  await db().execute(sql`update aim_outbox set status='sent', sent_at=now() where id=${rowId}`);
  await audit(action, { ...detail, ruleId: item.ruleId, recipient: item.recipient, resultId: res?.message_id ?? res?.id });
  return "sent";
}

export async function processCommentRules(ctx: ToolContext, settings: AimSettings, owner: string) {
  if (!(await getAutodmEnabled())) return { skipped: "master switch off" };
  const { campaigns, rules } = autodm;
  const cs = (await db().select().from(campaigns)).filter((c: typeof campaigns.$inferSelect) => c.isActive);
  if (!cs.length) return { active: 0 };
  const rs = (await db().select().from(rules)).filter((r: typeof rules.$inferSelect) => r.isActive);
  const all = cs.map((c: typeof campaigns.$inferSelect) => ({
    campaign: c,
    rules: rs.filter((r: typeof rules.$inferSelect) => r.campaignId === c.id),
  }));
  if (!all.some((c: { rules: unknown[] }) => c.rules.length)) return { active: 0 };
  const mediaIds = new Set<string>();
  for (const c of cs) for (const id of campaignMediaIds(c)) mediaIds.add(id);
  if (cs.some((c: typeof campaigns.$inferSelect) => campaignMediaIds(c).length === 0)) {
    const recent = await ctx.client.get<{ data: Array<{ id: string }> }>(`/${await ctx.getUserId()}/media`, { fields: "id", limit: 5 });
    for (const m of recent.data ?? []) mediaIds.add(m.id);
  }
  const ownerLc = owner.toLowerCase();
  const igId = await ctx.getUserId();
  let sent = 0;
  const out: Array<Record<string, unknown>> = [];
  for (const mediaId of [...mediaIds].slice(0, 10)) {
    const page = await ctx.client.get<{ data: IgComment[] }>(`/${mediaId}/comments`, {
      fields: "id,text,timestamp,username,from{id,username}",
      limit: 50,
    });
    for (const c of page.data ?? []) {
      if (sent >= MAX_COMMENT_SENDS) break;
      const username = (c.from?.username ?? c.username ?? "").toLowerCase();
      if (!username || username === ownerLc) continue;
      if (Date.now() - Date.parse(c.timestamp) > 7 * 86_400_000) continue;
      const hit = pickMatch(c.text ?? "", campaignsForMedia(all, mediaId));
      if (!hit) continue;
      if (settings.mode !== "live" && !settings.testers.includes(username)) continue;
      if (hit.rule.oncePerUser) {
        const prior = await q<{ id: string }>(sql`
          select id from aim_outbox where kind in ('comment_dm', 'comment_reply') and rule_id = ${hit.rule.id}
            and recipient = ${username} and status = 'sent' limit 1`);
        if (prior.length) continue;
      }
      const vars = { username, keyword: templateKeyword(hit.keyword) };
      const publicText = renderTemplate(pickRandom(hit.rule.publicReplies.filter((r: string) => r.trim())) ?? "", vars).trim();
      const dmBody = renderTemplate(hit.rule.dmMessage ?? "", vars).trim();
      const dmText = [dmBody, hit.rule.dmButtonUrl].filter(Boolean).join("\n");
      const detail = { commentId: c.id, mediaId };
      let dm: string | undefined;
      if (dmText) {
        dm = await sendOnce(
          { kind: "comment_dm", key: `comment_dm:${c.id}`, recipient: username, body: dmText, ruleId: hit.rule.id },
          () => ctx.client.request(`/${igId}/messages`, { method: "POST", body: { recipient: { comment_id: c.id }, message: { text: dmText } } }),
          detail,
        );
      }
      let reply: string | undefined;
      if (publicText && (dm === undefined || dm === "sent")) {
        reply = await sendOnce(
          { kind: "comment_reply", key: `comment:${c.id}`, recipient: username, body: publicText, ruleId: hit.rule.id },
          () => ctx.client.request(`/${c.id}/replies`, { method: "POST", body: { message: publicText } }),
          detail,
        );
      }
      if (dm === "sent" || reply === "sent") sent++;
      if ([dm, reply].some((r) => r === "sent" || r === "failed")) out.push({ commentId: c.id, dm, reply });
    }
  }
  return { sent, results: out };
}

/* --------------------------------- runners --------------------------------- */

async function step<T>(name: string, fn: () => Promise<T>) {
  try {
    return await fn();
  } catch (e) {
    return { error: `${name}: ${e instanceof Error ? e.message.slice(0, 200) : String(e)}` };
  }
}

/** Every 15 minutes. */
export async function runPoll() {
  await ensureSchema();
  await countRun("poll");
  const settings = await getAimSettings();
  const ctx = await instagramContext(true);
  if (!ctx) return { skipped: "Instagram not connected" };
  const result = {
    posts: await step("posts", () => publishDuePosts(ctx, settings)),
    messages: await step("messages", () => processMessages(ctx, settings)),
    comments: await step("comments", async () => {
      const r = await scanComments(ctx, env().OWNER_IG_USERNAME, 8, 7);
      return { newLeads: r.newLeads, unanswered: r.unanswered.length };
    }),
  };
  return result;
}

/**
 * Every 5 minutes: comment rules only. Separate from runPoll, whose conversation scan can use up
 * the function's time limit before the comments are reached.
 */
export async function runCommentRules() {
  await ensureSchema();
  await countRun("comments");
  if (!(await getAutodmEnabled())) return { skipped: "master switch off" };
  const ctx = await instagramContext(true);
  if (!ctx) return { skipped: "Instagram not connected" };
  try {
    return await processCommentRules(ctx, await getAimSettings(), env().OWNER_IG_USERNAME);
  } catch (e) {
    const error = e instanceof Error ? e.message.slice(0, 300) : String(e);
    await audit("comment.rules_failed", { error });
    return { error };
  }
}

/**
 * Daily: renews the long-lived Instagram token with instagram-mcp's own refresh logic.
 * The new token is written back (encrypted) to auto-dm's account row, so both systems use it.
 * Meta allows a refresh once the token is at least 24 hours old; it then lasts 60 days.
 */
export async function runDaily() {
  await ensureSchema();
  await countRun("daily");
  const owner = await ownerAccount();
  if (!owner) return { skipped: "Instagram not connected" };
  const { state } = await owner.tokens.info();
  // Unified Login gives a system-user token without an expiry date: nothing to refresh.
  if (!state.expires_at) return { skipped: "token does not expire" };
  const obtained = state.obtained_at ? Date.parse(state.obtained_at) : 0;
  const expires = state.expires_at ? Date.parse(state.expires_at) : 0;
  const ageDays = (Date.now() - obtained) / 86_400_000;
  const leftDays = expires ? (expires - Date.now()) / 86_400_000 : 0;
  if (obtained && ageDays < 7 && leftDays > 30) return { skipped: "token is fresh", leftDays: Math.round(leftDays) };
  try {
    const next = await owner.tokens.refresh();
    await audit("token.refresh", { ok: true, expiresAt: next.expires_at });
    return { refreshed: true, expiresAt: next.expires_at };
  } catch (e) {
    await audit("token.refresh", { ok: false, error: e instanceof Error ? e.message.slice(0, 200) : "error" });
    return { refreshed: false };
  }
}

/** Mondays: weekly report saved for ChatGPT (aim_saved_reports). */
export async function runWeekly() {
  await ensureSchema();
  await countRun("weekly");
  const ctx = await instagramContext(false);
  if (!ctx) return { skipped: "Instagram not connected" };
  const report = await buildReport(ctx, 7);
  await audit("report.weekly", report);
  return { saved: true };
}
