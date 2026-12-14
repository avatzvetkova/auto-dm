import { type SQL, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import * as autodm from "@/server/db/schema";
import { env } from "./env";

export { autodm };

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyDb = { execute: (q: SQL) => Promise<any>; select: any; insert: any; update: any; delete: any; query: any };

let orm: AnyDb | undefined;

/** Drizzle client typed loosely; auto-dm's schema is passed so its tables can be queried. */
export function db(): AnyDb {
  if (!orm) {
    // prepare:false is required by Supabase's transaction pooler; max 1 keeps serverless usage tiny.
    const client = postgres(env().DATABASE_URL, { prepare: false, max: 1, idle_timeout: 5, connect_timeout: 10 });
    orm = drizzle(client, { schema: autodm }) as unknown as AnyDb;
  }
  return orm;
}

/** Run raw SQL (aim_* tables) and always get an array of rows back, whatever the driver. */
export async function q<T = Record<string, unknown>>(query: SQL): Promise<T[]> {
  const res = await db().execute(query);
  return (Array.isArray(res) ? res : res.rows) as T[];
}

/** Tests swap in an in-memory database (PGlite). */
export function setDbForTests(d: AnyDb) {
  orm = d;
}

/** A JS string array as a Postgres text[] (drizzle would otherwise expand it into a value list). */
export function textArray(values: readonly string[]) {
  return sql`array(select jsonb_array_elements_text(${JSON.stringify(values)}::jsonb))::text[]`;
}
