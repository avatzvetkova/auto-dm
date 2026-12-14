import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { sql } from "drizzle-orm";
import { createHash } from "node:crypto";
import { z } from "zod";
import { db, q, textArray } from "../db";
import { audit } from "../schema";
import { env } from "../env";
import { getAimSettings, setAimSetting } from "../settings";
import { instagramContext } from "../instagram";
import { checkReply, guessCategory, referralReasons, TONE_GUIDE, type Category, type Issue } from "../style";
import { ok, fail, READ, WRITE_SAFE } from "./util";

/**
 * Contextual replies. ChatGPT (Ava's own subscription) reads the context these tools return and writes
 * each reply in her voice; the server only supplies context, checks quality, stores drafts, and sends
 * what Ava approved. Nothing here generates text on its own.
 */

const PLATFORMS = ["instagram", "facebook"] as const;
const MODES = ["A", "B", "C"] as const;
const CATEGORIES = ["personal", "professional", "listing", "interview", "humor", "emotional", "critical"] as const;
const REF_KINDS = ["personal", "professional", "listing", "humor", "sensitive", "public_comment", "private_message"] as const;

type Platform = (typeof PLATFORMS)[number];
type Mode = (typeof MODES)[number];

interface IgComment {
  id: string;
  text?: string;
  username?: string;
  timestamp?: string;
  like_count?: number;
  replies?: { data?: Array<{ id: string; text?: string; username?: string; timestamp?: string }> };
}

interface Profile {
  category: Category | null;
  mode: Mode | null;
  instructions: string | null;
  brief: string | null;
}

async function profileOf(platform: Platform, mediaId: string): Promise<Profile> {
  const [p] = await q<Profile>(sql`select category, mode, instructions, brief from aim_post_profiles where platform=${platform} and media_id=${mediaId}`);
  return p ?? { category: null, mode: null, instructions: null, brief: null };
}

async function defaultMode(platform: Platform): Promise<Mode> {
  return (await getAimSettings()).defaultModes[platform];
}

async function effectiveMode(platform: Platform, mediaId: string): Promise<Mode> {
  return (await profileOf(platform, mediaId)).mode ?? (await defaultMode(platform));
}

const STYLE_RULES = `Пиша като Ава Цветкова, в първо лице единствено число.
Без обръщения: без ти/теб/твой, без Вие/Ви/Вас/Ваш, по възможност без глаголи във второ лице, без имена, прякори, потребителски имена и поздрави.
Без тирета, хаштагове, излишни емоджита, рекламни добавки, подписи и телефон.
Без изкуствен ентусиазъм, клишета, общи благодарности и генерични заключения. Не измислям факти, мнения и данни за имоти.
Всеки отговор е отделна мисъл: различно начало, ритъм и дължина. Не повтарям коментара.
Ако липсва нужен контекст, не гадая: отбелязвам черновата за преглед или питам Ава.
Преговори, комисиони, оплаквания, лични данни, конфиденциални имоти, правни и спорни теми се оставят за Ава.`;

async function igCommentsWithReplies(mediaId: string) {
  const ctx = await instagramContext(false);
  if (!ctx) throw new Error("Instagram още не е свързан.");
  const res = await ctx.client.get<{ data: IgComment[] }>(`/${mediaId}/comments`, {
    fields: "id,text,username,timestamp,like_count,replies{id,text,username,timestamp}",
    limit: 100,
  });
  return { ctx, comments: res.data ?? [] };
}

async function fetchImage(url: string | undefined) {
  if (!url) return undefined;
  try {
    const r = await fetch(url);
    const type = r.headers.get("content-type") ?? "";
    if (!r.ok || !type.startsWith("image/")) return undefined;
    const buf = Buffer.from(await r.arrayBuffer());
    if (buf.length > 900_000) return undefined;
    return { type: "image" as const, data: buf.toString("base64"), mimeType: type.split(";")[0] };
  } catch {
    return undefined;
  }
}

function fbId(postRef: string, text: string) {
  return `fb_${createHash("sha256").update(`${postRef}\n${text}`).digest("base64url").slice(0, 20)}`;
}

export function registerReplyTools(server: McpServer) {
  server.registerTool(
    "aim_get_post_context",
    {
      title: "Пълен контекст на публикация и коментарите под нея",
      description:
        "ALWAYS call this before writing any reply to comments. Returns the publication (caption, type, date, image preview), Ava's per-post instructions and brief/transcript, the detected tone, every comment with the replies already given (including Ava's), which comments are still unanswered, existing drafts, the communication mode and Ava's style references. Use mediaId 'latest' for the newest post.",
      inputSchema: { mediaId: z.string().default("latest"), onlyUnanswered: z.boolean().default(false) },
      annotations: { ...READ, openWorldHint: true },
    },
    async ({ mediaId, onlyUnanswered }) => {
      const ctx = await instagramContext(false);
      if (!ctx) return fail("Instagram още не е свързан.");
      const igId = await ctx.getUserId();
      let id = mediaId;
      if (id === "latest") {
        const list = await ctx.client.get<{ data: Array<{ id: string }> }>(`/${igId}/media`, { fields: "id", limit: 1 });
        id = list.data?.[0]?.id ?? "";
        if (!id) return fail("Няма публикации.");
      }
      const media = await ctx.client.get<Record<string, string>>(`/${id}`, {
        fields: "id,caption,media_type,media_product_type,permalink,timestamp,thumbnail_url,media_url,comments_count",
      });
      const { comments } = await igCommentsWithReplies(id);
      const owner = env().OWNER_IG_USERNAME.toLowerCase();
      const profile = await profileOf("instagram", id);
      const category = profile.category ?? guessCategory(media.caption ?? "");
      const drafts = await q(sql`select comment_id, reply_text, status from aim_reply_drafts where platform='instagram' and media_id=${id} and status in ('proposed','approved','sent')`);
      const draftFor = new Set(drafts.map((d) => String(d.comment_id)));
      const avaReplies: string[] = [];
      const list = comments
        .filter((c) => (c.username ?? "").toLowerCase() !== owner)
        .map((c) => {
          const replies = (c.replies?.data ?? []).map((r) => ({ byAva: (r.username ?? "").toLowerCase() === owner, text: r.text ?? "", at: r.timestamp }));
          replies.filter((r) => r.byAva).forEach((r) => avaReplies.push(r.text));
          return {
            commentId: c.id,
            at: c.timestamp,
            text: c.text ?? "",
            likes: c.like_count ?? 0,
            thread: replies,
            answeredByAva: replies.some((r) => r.byAva),
            hasDraft: draftFor.has(c.id),
            mustReferToAva: referralReasons(c.text ?? ""),
          };
        });
      const shown = onlyUnanswered ? list.filter((c) => !c.answeredByAva && !c.hasDraft) : list;
      const refs = await q(sql`select kind, text, note from aim_style_refs order by created_at desc limit 40`);
      const image = await fetchImage(media.media_type === "IMAGE" ? media.media_url : media.thumbnail_url);
      const payload = {
        publication: {
          mediaId: id,
          type: media.media_product_type === "REELS" ? "Reel" : media.media_type,
          at: media.timestamp,
          permalink: media.permalink,
          caption: media.caption ?? "",
          brief: profile.brief ?? null,
          transcriptAvailable: Boolean(profile.brief),
          visualPreview: image ? "приложено изображение" : "няма",
        },
        communication: {
          mode: profile.mode ?? (await defaultMode("instagram")),
          tone: category,
          toneGuide: TONE_GUIDE[category],
          postInstructions: profile.instructions,
          rules: STYLE_RULES,
          note: "Указанията за конкретната публикация имат предимство пред общите правила.",
        },
        avaPreviousRepliesUnderThisPost: avaReplies,
        comments: shown,
        counts: { total: list.length, unanswered: list.filter((c) => !c.answeredByAva).length },
        styleReferences: refs,
        missingContext: [
          !profile.brief && media.media_type === "VIDEO" ? "Няма препис на видеото. Ако отговорът зависи от казаното във видеото, поискай от Ава кратко резюме или препис (aim_set_post_strategy brief)." : null,
        ].filter(Boolean),
      };
      const content: Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }> = [
        { type: "text", text: JSON.stringify(payload, null, 2) },
      ];
      if (image) content.push(image);
      return { content };
    },
  );

  server.registerTool(
    "aim_set_post_strategy",
    {
      title: "Указания за конкретна публикация",
      description:
        "Use when Ava gives instructions for one publication, e.g. 'тук с повече хумор', 'под това интервю професионално', 'само предложения, без изпращане' (mode A), 'само автоматичния линк' (mode C plus a keyword campaign). Also stores a brief or video transcript Ava provides.",
      inputSchema: {
        platform: z.enum(PLATFORMS).default("instagram"),
        mediaId: z.string(),
        mode: z.enum(MODES).optional().describe("A: само чернови; B: с одобрение; C: автоматично само одобрени правила"),
        category: z.enum(CATEGORIES).optional(),
        instructions: z.string().max(1500).optional(),
        brief: z.string().max(8000).optional().describe("Summary or transcript of what Ava says in the video, interview topic, facts she approved"),
      },
      annotations: WRITE_SAFE,
    },
    async (a) => {
      await db().execute(sql`
        insert into aim_post_profiles (platform, media_id, category, mode, instructions, brief)
        values (${a.platform}, ${a.mediaId}, ${a.category ?? null}, ${a.mode ?? null}, ${a.instructions ?? null}, ${a.brief ?? null})
        on conflict (platform, media_id) do update set
          category = coalesce(excluded.category, aim_post_profiles.category),
          mode = coalesce(excluded.mode, aim_post_profiles.mode),
          instructions = coalesce(excluded.instructions, aim_post_profiles.instructions),
          brief = coalesce(excluded.brief, aim_post_profiles.brief),
          updated_at = now()`);
      await audit("post.strategy", { platform: a.platform, mediaId: a.mediaId, mode: a.mode, category: a.category });
      return ok({ saved: true, ...a, brief: a.brief ? "запазено" : undefined });
    },
  );

  server.registerTool(
    "aim_set_default_mode",
    {
      title: "Режим по подразбиране за платформа",
      description: "A: само чернови, B: одобрение (по подразбиране), C: автоматично само одобрени правила.",
      inputSchema: { platform: z.enum(PLATFORMS), mode: z.enum(MODES) },
      annotations: WRITE_SAFE,
    },
    async ({ platform, mode }) => {
      const next = { ...(await getAimSettings()).defaultModes, [platform]: mode };
      await setAimSetting("defaultModes", next);
      await audit("default_mode", next);
      return ok({ defaultModes: next });
    },
  );

  server.registerTool(
    "aim_save_reply_drafts",
    {
      title: "Запазване на предложени отговори за преглед",
      description:
        "After writing replies from aim_get_post_context, save them here. Each draft is checked for direct address (ти/Вие), names, dashes, hashtags, phone numbers, clichés, repetition of earlier replies and topics that must go to Ava. Returns the original comment next to each proposed reply with any problems. Rewrite and save again any draft marked 'block'. Nothing is sent.",
      inputSchema: {
        platform: z.enum(PLATFORMS).default("instagram"),
        mediaId: z.string(),
        drafts: z
          .array(
            z.object({
              commentId: z.string().optional().describe("Instagram comment id; for Facebook leave empty"),
              commentText: z.string(),
              reply: z.string().max(2000),
              category: z.enum(CATEGORIES).optional(),
              authorName: z.string().optional().describe("Shown name of the comment author, used only to check it is not repeated; not stored"),
            }),
          )
          .min(1)
          .max(60),
      },
      annotations: WRITE_SAFE,
    },
    async (a) => {
      let previous: string[] = [];
      let names: string[] = [];
      if (a.platform === "instagram") {
        try {
          const { comments } = await igCommentsWithReplies(a.mediaId);
          const owner = env().OWNER_IG_USERNAME.toLowerCase();
          for (const c of comments) {
            if (c.username) names.push(c.username);
            for (const r of c.replies?.data ?? []) if ((r.username ?? "").toLowerCase() === owner && r.text) previous.push(r.text);
          }
        } catch {
          /* context unavailable: checks still run on the batch itself */
        }
      }
      const stored = await q<{ reply_text: string }>(sql`select reply_text from aim_reply_drafts
        where platform=${a.platform} and media_id=${a.mediaId} and status in ('proposed','approved','sent')`);
      previous = previous.concat(stored.map((s) => s.reply_text));
      names = names.concat(a.drafts.map((d) => d.authorName ?? "").filter(Boolean));

      const results = [];
      for (const d of a.drafts) {
        const commentId = d.commentId ?? fbId(a.mediaId, d.commentText);
        const issues: Issue[] = checkReply(d.reply, { names, previous, comment: d.commentText });
        const refer = referralReasons(d.commentText);
        // Replace an earlier proposal for the same comment.
        await db().execute(sql`update aim_reply_drafts set status='superseded', updated_at=now()
          where platform=${a.platform} and comment_id=${commentId} and status='proposed'`);
        const sent = await q(sql`select 1 from aim_reply_drafts where platform=${a.platform} and comment_id=${commentId} and status in ('approved','sent')`);
        if (sent.length) {
          results.push({ commentId, comment: d.commentText, reply: d.reply, skipped: "Вече има одобрен или изпратен отговор." });
          continue;
        }
        const [row] = await q<{ id: string }>(sql`
          insert into aim_reply_drafts (platform, media_id, comment_id, comment_text, reply_text, category, issues, refer_to_ava)
          values (${a.platform}, ${a.mediaId}, ${commentId}, ${d.commentText}, ${d.reply}, ${d.category ?? null},
                  ${JSON.stringify(issues)}::jsonb, ${textArray(refer)}) returning id`);
        previous.push(d.reply);
        results.push({
          draftId: row.id,
          comment: d.commentText,
          proposedReply: d.reply,
          problems: issues,
          mustReferToAva: refer,
          canApprove: !issues.some((i) => i.severity === "block"),
        });
      }
      await audit("drafts.save", { platform: a.platform, mediaId: a.mediaId, count: results.length });
      return ok({ mode: await effectiveMode(a.platform, a.mediaId), drafts: results });
    },
  );

  server.registerTool(
    "aim_list_reply_drafts",
    {
      title: "Чернови на отговори: коментар и предложение един до друг",
      description: "Shows each original comment next to its proposed reply, with status and problems.",
      inputSchema: {
        platform: z.enum(PLATFORMS).optional(),
        mediaId: z.string().optional(),
        status: z.enum(["proposed", "approved", "rejected", "sent", "failed"]).optional(),
      },
      annotations: READ,
    },
    async (a) =>
      ok(
        await q(sql`select id as "draftId", platform, media_id as "mediaId", comment_text as comment, reply_text as "proposedReply",
                    status, issues as problems, refer_to_ava as "mustReferToAva", edited, created_at
                    from aim_reply_drafts
                    where status <> 'superseded'
                      and (${a.platform ?? null}::text is null or platform = ${a.platform ?? null})
                      and (${a.mediaId ?? null}::text is null or media_id = ${a.mediaId ?? null})
                      and (${a.status ?? null}::text is null or status = ${a.status ?? null})
                    order by created_at desc limit 100`),
      ),
  );

  server.registerTool(
    "aim_edit_reply_draft",
    {
      title: "Корекция на отговор",
      description: "Ava's correction of a proposed reply. Rechecked; by default the corrected text is kept as a style example for the future.",
      inputSchema: {
        draftId: z.string().uuid(),
        reply: z.string().max(2000),
        rememberAsExample: z.boolean().default(true),
      },
      annotations: WRITE_SAFE,
    },
    async ({ draftId, reply, rememberAsExample }) => {
      const [d] = await q<{ platform: string; media_id: string; comment_text: string; category: string | null; status: string }>(
        sql`select platform, media_id, comment_text, category, status from aim_reply_drafts where id=${draftId}`,
      );
      if (!d || !["proposed", "approved", "rejected"].includes(d.status)) return fail("Няма такава чернова за редакция.");
      const others = await q<{ reply_text: string }>(sql`select reply_text from aim_reply_drafts
        where media_id=${d.media_id} and id<>${draftId} and status in ('proposed','approved','sent')`);
      const issues = checkReply(reply, { previous: others.map((o) => o.reply_text), comment: d.comment_text });
      await db().execute(sql`update aim_reply_drafts set reply_text=${reply}, issues=${JSON.stringify(issues)}::jsonb,
        edited=true, status='proposed', updated_at=now() where id=${draftId}`);
      if (rememberAsExample && !issues.some((i) => i.severity === "block")) {
        const kind = d.category === "humor" ? "humor" : d.category === "emotional" || d.category === "critical" ? "sensitive" : d.category === "listing" ? "listing" : d.category === "professional" || d.category === "interview" ? "professional" : "public_comment";
        await db().execute(sql`insert into aim_style_refs (kind, text, note, source) values (${kind}, ${reply}, ${"Корекция на Ава"}, 'correction')`);
      }
      return ok({ draftId, problems: issues, status: "proposed", savedAsExample: rememberAsExample });
    },
  );

  server.registerTool(
    "aim_review_reply_drafts",
    {
      title: "Одобряване или отхвърляне на отговори (поотделно или наведнъж)",
      description:
        "Use ONLY with Ava's explicit decision. Approve or reject the listed drafts. Drafts with blocking problems cannot be approved. Drafts that must be referred to Ava need approveReferred=true, which she must say explicitly.",
      inputSchema: {
        draftIds: z.array(z.string().uuid()).min(1).max(60),
        decision: z.enum(["approve", "reject"]),
        approveReferred: z.boolean().default(false),
      },
      annotations: WRITE_SAFE,
    },
    async ({ draftIds, decision, approveReferred }) => {
      const out = [];
      for (const id of draftIds) {
        const [d] = await q<{ issues: Issue[]; refer_to_ava: string[]; status: string }>(sql`select issues, refer_to_ava, status from aim_reply_drafts where id=${id}`);
        if (!d || d.status !== "proposed") {
          out.push({ id, result: "няма такава предложена чернова" });
          continue;
        }
        if (decision === "approve" && d.issues.some((i) => i.severity === "block")) {
          out.push({ id, result: "не може: има блокиращ проблем" });
          continue;
        }
        if (decision === "approve" && d.refer_to_ava.length && !approveReferred) {
          out.push({ id, result: `изисква изрично решение на Ава (${d.refer_to_ava.join(", ")})` });
          continue;
        }
        await db().execute(sql`update aim_reply_drafts set status=${decision === "approve" ? "approved" : "rejected"}, updated_at=now() where id=${id}`);
        out.push({ id, result: decision === "approve" ? "одобрен" : "отхвърлен" });
      }
      await audit("drafts.review", { decision, count: draftIds.length });
      return ok(out);
    },
  );

  server.registerTool(
    "aim_send_approved_replies",
    {
      title: "Изпращане на одобрените отговори в Instagram",
      description:
        "Publishes Ava's APPROVED replies under her Instagram comments. Works only in live mode and never for posts in mode A. Each comment is re-checked so a second reply is never posted. Facebook replies cannot be sent through Meta's API; they are marked ready to copy.",
      inputSchema: { mediaId: z.string(), max: z.number().int().min(1).max(30).default(30) },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async ({ mediaId, max }) => {
      const settings = await getAimSettings();
      if (settings.mode !== "live") return ok({ sent: 0, note: "Тестов режим: нищо не се изпраща. Одобрените отговори остават готови." });
      if ((await effectiveMode("instagram", mediaId)) === "A") return ok({ sent: 0, note: "Тази публикация е в режим A (само чернови)." });
      const ctx = await instagramContext(true);
      if (!ctx) return fail("Instagram още не е свързан.");
      const owner = env().OWNER_IG_USERNAME.toLowerCase();
      const drafts = await q<{ id: string; comment_id: string; reply_text: string }>(sql`
        select id, comment_id, reply_text from aim_reply_drafts
        where platform='instagram' and media_id=${mediaId} and status='approved' order by created_at limit ${max}`);
      const result = [];
      for (const d of drafts) {
        try {
          const existing = await ctx.client.get<{ data: Array<{ username?: string }> }>(`/${d.comment_id}/replies`, { fields: "username" });
          if ((existing.data ?? []).some((r) => (r.username ?? "").toLowerCase() === owner)) {
            await db().execute(sql`update aim_reply_drafts set status='superseded', error='Вече има отговор от Ава', updated_at=now() where id=${d.id}`);
            result.push({ id: d.id, skipped: "вече отговорено" });
            continue;
          }
          await ctx.client.post(`/${d.comment_id}/replies`, { message: d.reply_text });
          await db().execute(sql`update aim_reply_drafts set status='sent', sent_at=now(), updated_at=now() where id=${d.id}`);
          result.push({ id: d.id, sent: true });
        } catch (e) {
          await db().execute(sql`update aim_reply_drafts set status='failed', error=${e instanceof Error ? e.message.slice(0, 300) : "error"}, updated_at=now() where id=${d.id}`);
          result.push({ id: d.id, failed: true });
        }
      }
      await audit("drafts.send", { mediaId, count: result.length });
      return ok(result);
    },
  );

  server.registerTool(
    "aim_mark_facebook_reply_posted",
    {
      title: "Отбелязване, че отговор във Facebook е публикуван от Ава",
      description: "Facebook personal profiles have no reply API. After Ava posts a reply herself, mark it as sent so it is never proposed again.",
      inputSchema: { draftIds: z.array(z.string().uuid()).min(1).max(60) },
      annotations: WRITE_SAFE,
    },
    async ({ draftIds }) => {
      for (const id of draftIds)
        await db().execute(sql`update aim_reply_drafts set status='sent', sent_at=now(), updated_at=now() where id=${id} and platform='facebook' and status in ('proposed','approved')`);
      return ok({ marked: draftIds.length });
    },
  );

  /* ------------------------------ style library ------------------------------ */

  server.registerTool(
    "aim_list_style_references",
    {
      title: "Моята библиотека с примери и стилови предпочитания",
      description: "Ava's approved replies and style notes, by kind.",
      inputSchema: { kind: z.enum(REF_KINDS).optional() },
      annotations: READ,
    },
    async ({ kind }) =>
      ok(await q(kind ? sql`select * from aim_style_refs where kind=${kind} order by created_at desc` : sql`select * from aim_style_refs order by kind, created_at desc`)),
  );

  server.registerTool(
    "aim_add_style_reference",
    {
      title: "Нов пример или стилово предпочитание",
      description: "Store an example of Ava's own writing or a style preference. Remove names, usernames and other people's details first.",
      inputSchema: { kind: z.enum(REF_KINDS), text: z.string().min(1).max(2000), note: z.string().max(300).optional() },
      annotations: WRITE_SAFE,
    },
    async (a) => {
      if (/@[\w.]{3,}|(\+?359|0)8[789]\d{7}/.test(a.text)) return fail("Примерът съдържа потребителско име или телефон. Махнете ги и опитайте отново.");
      const [row] = await q<{ id: string }>(sql`insert into aim_style_refs (kind, text, note) values (${a.kind}, ${a.text}, ${a.note ?? null}) returning id`);
      return ok({ id: row.id });
    },
  );

  server.registerTool(
    "aim_update_style_reference",
    {
      title: "Промяна на пример",
      description: "Edit a stored style reference.",
      inputSchema: { id: z.string().uuid(), kind: z.enum(REF_KINDS).optional(), text: z.string().max(2000).optional(), note: z.string().max(300).nullable().optional() },
      annotations: WRITE_SAFE,
    },
    async (a) => {
      const res = await q(sql`update aim_style_refs set kind=coalesce(${a.kind ?? null}, kind), text=coalesce(${a.text ?? null}, text),
        note=${a.note === undefined ? sql`note` : a.note} where id=${a.id} returning id`);
      return res.length ? ok({ updated: a.id }) : fail("Няма такъв пример.");
    },
  );

  server.registerTool(
    "aim_delete_style_reference",
    {
      title: "Изтриване на пример",
      description: "Removes a stored style reference at Ava's request.",
      inputSchema: { id: z.string().uuid() },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async ({ id }) => {
      await db().execute(sql`delete from aim_style_refs where id=${id}`);
      return ok({ deleted: id });
    },
  );

  server.registerTool(
    "aim_check_reply",
    {
      title: "Проверка на един отговор",
      description: "Checks a single reply text against the communication rules without saving it.",
      inputSchema: { reply: z.string(), comment: z.string().optional(), previous: z.array(z.string()).default([]) },
      annotations: READ,
    },
    async (a) => ok({ problems: checkReply(a.reply, { comment: a.comment, previous: a.previous }), mustReferToAva: a.comment ? referralReasons(a.comment) : [] }),
  );
}
