import { sql } from "drizzle-orm";
import type { ToolContext } from "@ig/tools/context";
import { q, textArray } from "./db";
import { classifyIntents, detectLanguage, excerpt } from "./classify";

interface IgComment {
  id: string;
  text?: string;
  username?: string;
  timestamp?: string;
  from?: { id: string; username?: string };
  replies?: { data?: Array<{ id: string; username?: string; from?: { username?: string } }> };
}
interface IgMedia {
  id: string;
  permalink?: string;
  timestamp?: string;
  media_type?: string;
  caption?: string;
}

export interface ScanResult {
  mediaScanned: number;
  commentsSeen: number;
  newLeads: number;
  unanswered: Array<{ mediaId: string; permalink?: string; commentId: string; username?: string; text: string; at?: string }>;
}

/** Saves an enquiry as a lead if it shows any real-estate intent. Idempotent per comment/message id. */
export async function upsertLead(input: {
  source: "comment" | "dm" | "story";
  externalId: string;
  text: string;
  username?: string;
  mediaId?: string;
  permalink?: string;
}): Promise<boolean> {
  const intents = classifyIntents(input.text);
  if (!intents.length) return false;
  const rows = await q(sql`
    insert into aim_leads (source, external_id, media_id, media_permalink, ig_username, language, intents, excerpt)
    values (${input.source}, ${input.externalId}, ${input.mediaId ?? null}, ${input.permalink ?? null},
            ${input.username ?? null}, ${detectLanguage(input.text)}, ${textArray(intents)}, ${excerpt(input.text)})
    on conflict (external_id) do nothing returning id`);
  return rows.length > 0;
}

/**
 * Reads recent posts and their comments through instagram-mcp's client (official Graph API),
 * stores leads and reports comments that have no reply from the owner.
 */
export async function scanComments(ctx: ToolContext, owner: string, mediaLimit = 12, maxAgeDays = 14): Promise<ScanResult> {
  const igId = await ctx.getUserId();
  const media = await ctx.client.get<{ data: IgMedia[] }>(`/${igId}/media`, {
    fields: "id,permalink,timestamp,media_type,caption",
    limit: mediaLimit,
  });
  const cutoff = Date.now() - maxAgeDays * 86_400_000;
  const result: ScanResult = { mediaScanned: 0, commentsSeen: 0, newLeads: 0, unanswered: [] };
  for (const m of media.data ?? []) {
    result.mediaScanned++;
    const comments = await ctx.client.get<{ data: IgComment[] }>(`/${m.id}/comments`, {
      fields: "id,text,username,timestamp,from{id,username},replies{id,username,from{username}}",
      limit: 50,
    });
    for (const c of comments.data ?? []) {
      const who = (c.username ?? c.from?.username ?? "").toLowerCase();
      if (!c.text || who === owner.toLowerCase()) continue;
      if (c.timestamp && Date.parse(c.timestamp) < cutoff) continue;
      result.commentsSeen++;
      if (await upsertLead({ source: "comment", externalId: c.id, text: c.text, username: who || undefined, mediaId: m.id, permalink: m.permalink }))
        result.newLeads++;
      const answered = (c.replies?.data ?? []).some((r) => (r.username ?? r.from?.username ?? "").toLowerCase() === owner.toLowerCase());
      if (!answered)
        result.unanswered.push({ mediaId: m.id, permalink: m.permalink, commentId: c.id, username: who || undefined, text: excerpt(c.text, 200), at: c.timestamp });
    }
  }
  return result;
}
