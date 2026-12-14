import { desc, eq } from "drizzle-orm";
import { InstagramClient } from "@ig/instagram/client";
import { TokenStore, type TokenInfo, type TokenState } from "@ig/instagram/token";
import type { ToolContext } from "@ig/tools/context";
import type { Config } from "@ig/config";
import { autodm, db } from "./db";
import { decrypt, encrypt } from "./crypto";
import { env } from "./env";

/**
 * instagram-mcp keeps its token in a file in the user's home folder. On a serverless host that file
 * does not survive, so this subclass reads and writes the token that auto-dm already stores
 * (encrypted) in the database. Only the storage changes; all API logic is instagram-mcp's own.
 */
export class DbTokenStore extends TokenStore {
  private state?: TokenState;
  constructor(private readonly accountRowId: string, initial: TokenState) {
    super(undefined, undefined);
    this.state = initial;
  }
  override async info(): Promise<TokenInfo> {
    if (!this.state) throw new Error("Instagram is not connected");
    return { source: "cache", state: this.state };
  }
  override async getToken(): Promise<string> {
    return (await this.info()).state.access_token;
  }
  override async save(state: TokenState): Promise<void> {
    this.state = state;
    await db()
      .update(autodm.instagramAccounts)
      .set({
        accessTokenEnc: encrypt(state.access_token),
        tokenExpiresAt: state.expires_at ? new Date(state.expires_at) : null,
        tokenRefreshedAt: new Date(),
      })
      .where(eq(autodm.instagramAccounts.id, this.accountRowId));
  }
}

export interface OwnerAccount {
  rowId: string;
  igUserId: string;
  username: string;
}

/** The connected account, refused unless it is the owner's (@ava.tzvetkova). */
export async function ownerAccount(): Promise<{ account: OwnerAccount; tokens: DbTokenStore } | undefined> {
  const rows = await db()
    .select()
    .from(autodm.instagramAccounts)
    .where(eq(autodm.instagramAccounts.isActive, true))
    .orderBy(desc(autodm.instagramAccounts.updatedAt));
  const owner = env().OWNER_IG_USERNAME.toLowerCase();
  const row = (rows as Array<typeof autodm.instagramAccounts.$inferSelect>).find((r) => r.username.toLowerCase() === owner);
  if (!row) return undefined;
  const tokens = new DbTokenStore(row.id, {
    access_token: decrypt(row.accessTokenEnc),
    expires_at: row.tokenExpiresAt?.toISOString(),
    obtained_at: row.tokenRefreshedAt?.toISOString(),
  });
  return { account: { rowId: row.id, igUserId: row.igUserId, username: row.username }, tokens };
}

/** A ToolContext exactly like instagram-mcp's createContext(), backed by the database token. */
export async function instagramContext(writesEnabled: boolean): Promise<ToolContext | undefined> {
  const owner = await ownerAccount();
  if (!owner) return undefined;
  const config: Config = {
    apiVersion: env().IG_API_VERSION,
    tokenCachePath: "",
    writesEnabled,
    redirectUri: "",
    userId: owner.account.igUserId,
  };
  const client = new InstagramClient(owner.tokens, config.apiVersion);
  return {
    config,
    client,
    tokens: owner.tokens,
    getUserId: async () => owner.account.igUserId,
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  };
}
