import { eq, sql } from "drizzle-orm";
import { autodm, db, q } from "./db";
import { decrypt, encrypt } from "./crypto";

/**
 * Operating mode of this system.
 * test: nothing is sent to Instagram users; every outgoing message is saved as a draft in aim_outbox,
 *       except to usernames listed as testers.
 * live: approved and active rules send for real.
 */
export type Mode = "test" | "live";

export interface AimSettings {
  mode: Mode;
  testers: string[];
  /** Instagram writes from ChatGPT (publishing, replying, hiding). Off until Ava approves. */
  chatgptWritesEnabled: boolean;
  /** Communication mode per platform: A drafts only, B approval required (default), C automatic approved rules only. */
  defaultModes: { instagram: "A" | "B" | "C"; facebook: "A" | "B" | "C" };
}

const DEFAULTS: AimSettings = { mode: "test", testers: [], chatgptWritesEnabled: false, defaultModes: { instagram: "B", facebook: "A" } };

export async function getAimSettings(): Promise<AimSettings> {
  const rows = await q<{ key: string; value: unknown }>(sql`select key, value from aim_settings`);
  const out = { ...DEFAULTS } as Record<string, unknown>;
  for (const r of rows) out[r.key] = r.value;
  return out as unknown as AimSettings;
}

export async function setAimSetting<K extends keyof AimSettings>(key: K, value: AimSettings[K]) {
  await db().execute(
    sql`insert into aim_settings (key, value) values (${key}, ${JSON.stringify(value)}::jsonb)
        on conflict (key) do update set value = excluded.value, updated_at = now()`,
  );
}

/* auto-dm settings (stored by auto-dm in its own `settings` table) */

type Stored = { v: unknown } | { enc: string };

async function readAutodmSetting(key: string): Promise<unknown> {
  const rows = await db().select().from(autodm.settings).where(eq(autodm.settings.key, key)).limit(1);
  const row = rows[0] as { value: Stored } | undefined;
  if (!row) return undefined;
  return "enc" in row.value ? JSON.parse(decrypt(row.value.enc)) : row.value.v;
}

/** auto-dm's kill switch ("processing.enabled"). Default in auto-dm is true. */
export async function getAutodmEnabled(): Promise<boolean> {
  const v = await readAutodmSetting("processing.enabled");
  return v === undefined ? true : Boolean(v);
}

export async function setAutodmEnabled(enabled: boolean) {
  await db()
    .insert(autodm.settings)
    .values({ key: "processing.enabled", value: { v: enabled } })
    .onConflictDoUpdate({ target: autodm.settings.key, set: { value: { v: enabled }, updatedAt: new Date() } });
}

export async function getMetaApp(): Promise<{ appId: string; appSecret: string } | undefined> {
  const appId = (await readAutodmSetting("meta.appId")) as string | undefined;
  const appSecret = (await readAutodmSetting("meta.appSecret")) as string | undefined;
  return appId && appSecret ? { appId, appSecret } : undefined;
}

/**
 * Stores the Meta app id and App Secret the way auto-dm does (secret encrypted with APP_SECRET).
 * Callers must have proven the secret with appSecretIsValid() first.
 */
export async function setMetaApp(appId: string, appSecret: string) {
  const rows = [
    { key: "meta.appId", value: { v: appId } },
    { key: "meta.appSecret", value: { enc: encrypt(JSON.stringify(appSecret)) } },
  ];
  for (const r of rows) {
    await db()
      .insert(autodm.settings)
      .values(r)
      .onConflictDoUpdate({ target: autodm.settings.key, set: { value: r.value, updatedAt: new Date() } });
  }
}
