import { z } from "zod";

/**
 * Configuration comes only from environment variables set in the Netlify UI.
 * Nothing secret is ever committed to the repository.
 */
const schema = z.object({
  /** Same Supabase Postgres database that auto-dm uses (pooler connection string). */
  DATABASE_URL: z.string().url(),
  /** Must equal auto-dm's APP_SECRET: it decrypts the Instagram token and Meta app secret stored by auto-dm. */
  APP_SECRET: z.string().min(32),
  /** Public URL of this site, e.g. https://avasolis-ig-manager.netlify.app */
  PUBLIC_URL: z.string().url(),
  /** The only Instagram account allowed to sign in and to be managed. */
  OWNER_IG_USERNAME: z.string().default("ava.tzvetkova"),
  IG_API_VERSION: z.string().default("v25.0"),
  /** Meta app "Ava Tzvetkova Social Manager" (public id, not a secret). */
  META_APP_ID: z.string().regex(/^\d+$/).default("2615438545598536"),
  /** Facebook Login for Business configuration "ava.tzvetkova only": Instagram account asset only,
   * system-user token, five instagram_* permissions. Public id, not a secret. */
  META_LOGIN_CONFIG_ID: z.string().regex(/^\d+$/).default("4476674442642690"),
  /** Meta App Secret, set by Ava as a secret variable in Netlify. Server-side only, never logged. */
  META_APP_SECRET: z.string().regex(/^[0-9a-f]{32}$/i).optional(),
});

export type Env = z.infer<typeof schema>;
let cached: Env | undefined;

export function env(): Env {
  if (cached) return cached;
  const raw = process.env;
  const parsed = schema.safeParse({
    ...raw,
    DATABASE_URL: raw.DATABASE_URL ?? raw.POSTGRES_URL,
    // Netlify sets URL to the site's main address automatically.
    PUBLIC_URL: raw.PUBLIC_URL ?? raw.URL,
  });
  if (!parsed.success) {
    // Names only, never values.
    const names = [...new Set(parsed.error.issues.map((i) => i.path.join(".")))].join(", ");
    throw new Error(`Missing or invalid environment variables: ${names}`);
  }
  cached = parsed.data;
  return cached;
}

export function resetEnvForTests() {
  cached = undefined;
}
