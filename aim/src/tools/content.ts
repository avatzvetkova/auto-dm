import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { sql } from "drizzle-orm";
import { z } from "zod";
import { q, textArray } from "../db";
import { audit } from "../schema";
import { ok, fail, READ, WRITE_SAFE } from "./util";

/**
 * Scheduled publishing. The official API publishes immediately, so this system keeps a queue:
 * ChatGPT prepares a DRAFT (caption written with ava-humanizer), Ava approves it, and the scheduled
 * job publishes it at the chosen time through instagram-mcp's publishing code.
 */
export function registerContentTools(server: McpServer) {
  server.registerTool(
    "aim_schedule_post",
    {
      title: "Чернова на публикация с дата",
      description:
        "Prepare a post, Reel, carousel or Story for a future time. Created as DRAFT; nothing is published until Ava approves it with aim_approve_post. Media must be public https URLs (JPEG for images, MP4 for Reels). Write the caption in Ava's voice following the ava-humanizer skill.",
      inputSchema: {
        kind: z.enum(["image", "reel", "carousel", "story"]),
        mediaUrls: z.array(z.string().url()).min(1).max(10),
        caption: z.string().max(2200).optional(),
        publishAt: z.string().describe("ISO date-time with offset, e.g. 2026-12-20T18:30:00+02:00"),
      },
      annotations: WRITE_SAFE,
    },
    async (a) => {
      const at = new Date(a.publishAt);
      if (Number.isNaN(at.getTime())) return fail("Невалидна дата.");
      if (a.kind === "carousel" && a.mediaUrls.length < 2) return fail("Каруселът изисква поне 2 файла.");
      if (a.kind !== "carousel" && a.mediaUrls.length !== 1) return fail("Този вид публикация приема точно 1 файл.");
      const [row] = await q<{ id: string }>(sql`
        insert into aim_scheduled_posts (kind, media_urls, caption, publish_at)
        values (${a.kind}, ${textArray(a.mediaUrls)}, ${a.caption ?? null}, ${at.toISOString()}::timestamptz) returning id`);
      await audit("post.draft", { id: row.id, kind: a.kind, publishAt: at.toISOString() });
      return ok({ draft: row.id, status: "draft", publishAt: at.toISOString() });
    },
  );

  server.registerTool(
    "aim_list_scheduled_posts",
    {
      title: "Календар на публикациите",
      description: "Drafts, approved, published and failed scheduled posts.",
      inputSchema: { includePast: z.boolean().default(false) },
      annotations: READ,
    },
    async ({ includePast }) =>
      ok(
        await q(
          includePast
            ? sql`select * from aim_scheduled_posts order by publish_at desc limit 100`
            : sql`select * from aim_scheduled_posts where status in ('draft','approved') order by publish_at`,
        ),
      ),
  );

  server.registerTool(
    "aim_approve_post",
    {
      title: "Одобряване на публикация",
      description: "Use ONLY when Ava explicitly approves this specific draft. It will then be published at its scheduled time.",
      inputSchema: { id: z.string().uuid() },
      annotations: WRITE_SAFE,
    },
    async ({ id }) => {
      const res = await q(sql`update aim_scheduled_posts set status = 'approved', approved_at = now(), updated_at = now()
                              where id = ${id} and status = 'draft' returning id, publish_at`);
      if (!res.length) return fail("Няма чернова с този номер.");
      await audit("post.approve", { id });
      return ok({ approved: res[0] });
    },
  );

  server.registerTool(
    "aim_update_scheduled_post",
    {
      title: "Промяна на чернова",
      description: "Change caption, time or media of a draft or approved post. An approved post goes back to draft.",
      inputSchema: {
        id: z.string().uuid(),
        caption: z.string().max(2200).optional(),
        publishAt: z.string().optional(),
        mediaUrls: z.array(z.string().url()).min(1).max(10).optional(),
      },
      annotations: WRITE_SAFE,
    },
    async (a) => {
      const res = await q(sql`update aim_scheduled_posts set
          caption = coalesce(${a.caption ?? null}, caption),
          publish_at = coalesce(${a.publishAt ? new Date(a.publishAt).toISOString() : null}::timestamptz, publish_at),
          media_urls = ${a.mediaUrls ? textArray(a.mediaUrls) : sql`media_urls`},
          status = 'draft', approved_at = null, updated_at = now()
        where id = ${a.id} and status in ('draft','approved') returning id`);
      if (!res.length) return fail("Няма такава чернова.");
      await audit("post.update", { id: a.id });
      return ok({ updated: a.id, status: "draft" });
    },
  );

  server.registerTool(
    "aim_cancel_post",
    {
      title: "Отказ от публикация",
      description: "Cancels a draft or approved post. It stays in the history.",
      inputSchema: { id: z.string().uuid() },
      annotations: WRITE_SAFE,
    },
    async ({ id }) => {
      const res = await q(sql`update aim_scheduled_posts set status = 'cancelled', updated_at = now()
                              where id = ${id} and status in ('draft','approved') returning id`);
      if (!res.length) return fail("Няма такава чернова.");
      await audit("post.cancel", { id });
      return ok({ cancelled: id });
    },
  );
}
