import { sql } from "drizzle-orm";
import { db } from "./db";

/**
 * Tables owned by avasolis-instagram-manager. They live in the same database as auto-dm but use
 * the aim_ prefix and never alter auto-dm's own tables, so auto-dm can be updated from GitHub
 * without migration conflicts. Every statement is idempotent.
 */
const STATEMENTS = [
  `create table if not exists aim_settings (
     key text primary key,
     value jsonb not null,
     updated_at timestamptz not null default now())`,
  // Leads: minimal personal data (Instagram username only), no phone numbers or emails are stored.
  `create table if not exists aim_leads (
     id uuid primary key default gen_random_uuid(),
     source text not null check (source in ('comment','dm','story')),
     external_id text not null unique,
     media_id text,
     media_permalink text,
     ig_username text,
     language text,
     intents text[] not null default '{}',
     property_ref text,
     excerpt text,
     status text not null default 'new' check (status in ('new','contacted','qualified','viewing_requested','closed','not_relevant')),
     note text,
     created_at timestamptz not null default now(),
     updated_at timestamptz not null default now())`,
  `create index if not exists aim_leads_created_idx on aim_leads (created_at desc)`,
  `create table if not exists aim_scheduled_posts (
     id uuid primary key default gen_random_uuid(),
     kind text not null check (kind in ('image','reel','carousel','story')),
     media_urls text[] not null,
     caption text,
     publish_at timestamptz not null,
     status text not null default 'draft' check (status in ('draft','approved','published','failed','cancelled')),
     approved_at timestamptz,
     published_media_id text,
     error text,
     created_at timestamptz not null default now(),
     updated_at timestamptz not null default now())`,
  // Rules for messages that auto-dm does not cover: Story replies, Story mentions, DM keywords, FAQ.
  `create table if not exists aim_message_rules (
     id uuid primary key default gen_random_uuid(),
     name text not null,
     trigger text not null check (trigger in ('story_reply','story_mention','dm_keyword','faq')),
     keywords text[] not null default '{}',
     match_mode text not null default 'word' check (match_mode in ('word','exact','contains','any')),
     replies text[] not null,
     link_title text,
     link_url text,
     is_active boolean not null default false,
     priority integer not null default 0,
     created_at timestamptz not null default now(),
     updated_at timestamptz not null default now())`,
  // Every outgoing message this system would send. In test mode they stay as drafts.
  `create table if not exists aim_outbox (
     id uuid primary key default gen_random_uuid(),
     kind text not null,
     dedupe_key text not null unique,
     recipient text,
     body text not null,
     rule_id uuid,
     status text not null default 'draft' check (status in ('draft','sent','failed','skipped')),
     error text,
     created_at timestamptz not null default now(),
     sent_at timestamptz)`,
  `create table if not exists aim_audit (
     id bigserial primary key,
     at timestamptz not null default now(),
     action text not null,
     detail jsonb)`,
  // Per-publication communication strategy (Ava's instructions override general defaults).
  `create table if not exists aim_post_profiles (
     platform text not null default 'instagram' check (platform in ('instagram','facebook')),
     media_id text not null,
     category text,
     mode text check (mode in ('A','B','C')),
     instructions text,
     brief text,
     updated_at timestamptz not null default now(),
     primary key (platform, media_id))`,
  // Proposed replies, shown next to the original comment for review.
  `create table if not exists aim_reply_drafts (
     id uuid primary key default gen_random_uuid(),
     platform text not null default 'instagram',
     media_id text not null,
     comment_id text not null,
     comment_text text not null,
     reply_text text not null,
     category text,
     issues jsonb not null default '[]',
     refer_to_ava text[] not null default '{}',
     status text not null default 'proposed' check (status in ('proposed','approved','rejected','sent','failed','superseded')),
     edited boolean not null default false,
     error text,
     created_at timestamptz not null default now(),
     updated_at timestamptz not null default now(),
     sent_at timestamptz)`,
  `create unique index if not exists aim_reply_drafts_one_live on aim_reply_drafts (platform, comment_id) where status in ('proposed','approved','sent')`,
  // Ava's approved replies and style notes. No usernames or third-party data are kept.
  `create table if not exists aim_style_refs (
     id uuid primary key default gen_random_uuid(),
     kind text not null check (kind in ('personal','professional','listing','humor','sensitive','public_comment','private_message')),
     text text not null,
     note text,
     source text not null default 'manual' check (source in ('manual','approved','correction')),
     created_at timestamptz not null default now())`,
  `create table if not exists aim_oauth_clients (
     client_id text primary key,
     client_name text,
     redirect_uris text[] not null,
     created_at timestamptz not null default now())`,
  `create table if not exists aim_oauth_codes (
     code_hash text primary key,
     client_id text not null,
     redirect_uri text not null,
     code_challenge text not null,
     expires_at timestamptz not null,
     used boolean not null default false)`,
  `create table if not exists aim_oauth_tokens (
     token_hash text primary key,
     kind text not null check (kind in ('access','refresh')),
     client_id text not null,
     expires_at timestamptz not null,
     revoked boolean not null default false,
     created_at timestamptz not null default now())`,
  `create table if not exists aim_oauth_pending (
     state text primary key,
     payload jsonb not null,
     expires_at timestamptz not null)`,
  `create table if not exists aim_usage (
     day date not null,
     fn text not null,
     runs integer not null default 0,
     primary key (day, fn))`,
];

/** Supabase exposes the public schema through its REST API, so every aim_ table gets RLS with no
 * policies, as auto-dm does for its own tables. Only the server's direct connection can read them. */
const RLS_TABLES = [
  "aim_settings", "aim_leads", "aim_scheduled_posts", "aim_message_rules", "aim_outbox", "aim_audit",
  "aim_post_profiles", "aim_reply_drafts", "aim_style_refs", "aim_oauth_clients", "aim_oauth_codes",
  "aim_oauth_tokens", "aim_oauth_pending", "aim_usage",
];
for (const t of RLS_TABLES) STATEMENTS.push(`alter table ${t} enable row level security`);

/** auto-dm sends replies by default ("processing.enabled" absent means on). Until Ava approves
 * the rules, the switch is written as off once; an explicit later choice is never overwritten. */
STATEMENTS.push(
  `insert into settings (key, value, created_at, updated_at)
   values ('processing.enabled', '{"v": false}'::jsonb, now(), now())
   on conflict (key) do nothing`,
);

let ensured: Promise<void> | undefined;

export function ensureSchema(): Promise<void> {
  ensured ??= (async () => {
    for (const s of STATEMENTS) await db().execute(sql.raw(s));
  })().catch((e) => {
    ensured = undefined;
    throw e;
  });
  return ensured;
}

/** Runs every statement again regardless of the cached first run (tests only). */
export async function ensureSchemaForTests(): Promise<void> {
  ensured = undefined;
  await ensureSchema();
}

export async function audit(action: string, detail?: unknown) {
  await db().execute(sql`insert into aim_audit (action, detail) values (${action}, ${JSON.stringify(detail ?? null)}::jsonb)`);
}

export async function countRun(fn: string) {
  await db().execute(
    sql`insert into aim_usage (day, fn, runs) values (current_date, ${fn}, 1)
        on conflict (day, fn) do update set runs = aim_usage.runs + 1`,
  );
}
