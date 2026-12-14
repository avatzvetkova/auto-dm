import { sql } from "drizzle-orm";
import type { ToolContext } from "@ig/tools/context";
import { q } from "./db";

type Insight = { name: string; total_value?: { value?: number; breakdowns?: unknown }; values?: Array<{ value: number }> };

async function safe<T>(fn: () => Promise<T>): Promise<T | { error: string }> {
  try {
    return await fn();
  } catch (e) {
    return { error: e instanceof Error ? e.message.slice(0, 200) : String(e) };
  }
}

const ACCOUNT_METRICS = ["reach", "views", "accounts_engaged", "total_interactions", "likes", "comments", "saves", "shares", "profile_links_taps"];
const MEDIA_METRICS = "reach,views,saved,shares,likes,comments,total_interactions";

/** Weekly or monthly report: account totals, demographics, top content, best posting hours, leads per post. */
export async function buildReport(ctx: ToolContext, days: number) {
  const igId = await ctx.getUserId();
  const until = Math.floor(Date.now() / 1000);
  const since = until - days * 86_400;
  const prevSince = since - days * 86_400;

  const totals = async (from: number, to: number) => {
    const res = await ctx.client.get<{ data: Insight[] }>(`/${igId}/insights`, {
      metric: ACCOUNT_METRICS.join(","),
      metric_type: "total_value",
      period: "day",
      since: from,
      until: to,
    });
    return Object.fromEntries((res.data ?? []).map((m) => [m.name, m.total_value?.value ?? null]));
  };

  const current = await safe(() => totals(since, until));
  const previous = await safe(() => totals(prevSince, since));

  const demographics = await safe(async () => {
    const out: Record<string, unknown> = {};
    for (const breakdown of ["country", "city", "age", "gender"]) {
      const r = await ctx.client.get<{ data: Insight[] }>(`/${igId}/insights`, {
        metric: "follower_demographics",
        period: "lifetime",
        metric_type: "total_value",
        timeframe: "this_month",
        breakdown,
      });
      out[breakdown] = r.data?.[0]?.total_value?.breakdowns ?? null;
    }
    return out;
  });

  const media = await safe(async () => {
    const list = await ctx.client.get<{ data: Array<{ id: string; timestamp: string; media_type: string; media_product_type?: string; permalink: string; caption?: string }> }>(
      `/${igId}/media`,
      { fields: "id,timestamp,media_type,media_product_type,permalink,caption", limit: 40 },
    );
    const recent = (list.data ?? []).filter((m) => Date.parse(m.timestamp) / 1000 >= since - 60 * 86_400);
    const rows = [];
    for (const m of recent) {
      const ins = await safe(() => ctx.client.get<{ data: Insight[] }>(`/${m.id}/insights`, { metric: MEDIA_METRICS }));
      const metrics =
        "error" in ins ? {} : Object.fromEntries((ins.data ?? []).map((x) => [x.name, x.values?.[0]?.value ?? x.total_value?.value ?? null]));
      rows.push({
        id: m.id,
        type: m.media_product_type === "REELS" ? "Reel" : m.media_type,
        at: m.timestamp,
        permalink: m.permalink,
        caption: (m.caption ?? "").slice(0, 60),
        ...metrics,
      });
    }
    return rows;
  });

  let bestHours: unknown = null;
  let top: unknown = null;
  let reelsVsPosts: unknown = null;
  if (Array.isArray(media) && media.length) {
    const byHour = new Map<number, { n: number; reach: number }>();
    for (const m of media as Array<Record<string, unknown>>) {
      // Sofia local hour
      const h = Number(new Date(String(m.at)).toLocaleString("en-GB", { timeZone: "Europe/Sofia", hour: "2-digit", hour12: false }));
      const cur = byHour.get(h) ?? { n: 0, reach: 0 };
      cur.n++;
      cur.reach += Number(m.reach ?? 0);
      byHour.set(h, cur);
    }
    bestHours = [...byHour.entries()]
      .map(([hour, v]) => ({ hour, posts: v.n, avgReach: Math.round(v.reach / v.n) }))
      .sort((a, b) => b.avgReach - a.avgReach)
      .slice(0, 5);
    top = [...(media as Array<Record<string, unknown>>)]
      .sort((a, b) => Number(b.saved ?? 0) + Number(b.shares ?? 0) - (Number(a.saved ?? 0) + Number(a.shares ?? 0)))
      .slice(0, 5);
    const group = (t: string) => (media as Array<Record<string, unknown>>).filter((m) => (t === "Reel" ? m.type === "Reel" : m.type !== "Reel"));
    const avg = (arr: Array<Record<string, unknown>>, k: string) => (arr.length ? Math.round(arr.reduce((s, m) => s + Number(m[k] ?? 0), 0) / arr.length) : null);
    reelsVsPosts = {
      reels: { count: group("Reel").length, avgReach: avg(group("Reel"), "reach"), avgSaves: avg(group("Reel"), "saved"), avgShares: avg(group("Reel"), "shares") },
      posts: { count: group("post").length, avgReach: avg(group("post"), "reach"), avgSaves: avg(group("post"), "saved"), avgShares: avg(group("post"), "shares") },
    };
  }

  const sinceIso = new Date(since * 1000).toISOString();
  const leadsByPost = await q(sql`select coalesce(media_permalink, 'съобщения') as post, count(*)::int as leads,
                                   array_agg(distinct i) as intents
                                   from aim_leads, unnest(intents) i where created_at >= ${sinceIso}::timestamptz
                                   group by 1 order by 2 desc limit 10`);
  const leadsByIntent = await q(sql`select unnest(intents) as intent, count(*)::int as n from aim_leads
                                    where created_at >= ${sinceIso}::timestamptz group by 1 order by 2 desc`);

  return { periodDays: days, current, previous, demographics, reelsVsPosts, topBySavesAndShares: top, bestHoursSofia: bestHours, leadsByPost, leadsByIntent, media };
}
