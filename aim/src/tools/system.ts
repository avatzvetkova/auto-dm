import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { sql } from "drizzle-orm";
import { z } from "zod";
import { q } from "../db";
import { audit } from "../schema";
import { getAimSettings, getAutodmEnabled, setAimSetting, setAutodmEnabled } from "../settings";
import { ownerAccount } from "../instagram";
import { ok, READ, WRITE_SAFE } from "./util";

export function registerSystemTools(server: McpServer) {
  server.registerTool(
    "aim_status",
    {
      title: "Състояние на системата",
      description:
        "Use this first in any Instagram management conversation: shows connected account, test/live mode, kill switch, testers, token expiry and usage.",
      inputSchema: {},
      annotations: READ,
    },
    async () => {
      const s = await getAimSettings();
      const owner = await ownerAccount().catch(() => undefined);
      const usage = await q(sql`select fn, sum(runs)::int as runs from aim_usage
                                where day >= date_trunc('month', current_date) group by fn`);
      const expires = owner ? (await owner.tokens.info()).state.expires_at : undefined;
      return ok({
        account: owner ? `@${owner.account.username}` : "не е свързан",
        mode: s.mode === "test" ? "ТЕСТОВ (нищо не се изпраща на клиенти)" : "РЕАЛЕН",
        commentAutomationEnabled: await getAutodmEnabled(),
        chatgptInstagramWrites: s.chatgptWritesEnabled,
        testers: s.testers,
        tokenExpiresAt: expires ?? "неизвестно",
        runsThisMonth: usage,
      });
    },
  );

  server.registerTool(
    "aim_emergency_stop",
    {
      title: "Спиране на всички автоматизации",
      description:
        "Use this immediately when Ava says stop / спри / изключи всичко. Turns off auto-dm comment processing, switches to test mode and disables Instagram writes from ChatGPT. Nothing is deleted.",
      inputSchema: {},
      annotations: WRITE_SAFE,
    },
    async () => {
      await setAutodmEnabled(false);
      await setAimSetting("mode", "test");
      await setAimSetting("chatgptWritesEnabled", false);
      await audit("emergency_stop");
      return ok({ stopped: true, note: "Всички изпращания са спрени. Правилата са запазени." });
    },
  );

  server.registerTool(
    "aim_set_comment_automation",
    {
      title: "Включване/изключване на обработката на коментари",
      description: "auto-dm's master switch. Use only on Ava's explicit request.",
      inputSchema: { enabled: z.boolean() },
      annotations: WRITE_SAFE,
    },
    async ({ enabled }) => {
      await setAutodmEnabled(enabled);
      await audit("autodm.enabled", { enabled });
      return ok({ commentAutomationEnabled: enabled });
    },
  );

  server.registerTool(
    "aim_set_mode",
    {
      title: "Тестов или реален режим",
      description:
        "Switch between test mode (drafts only, testers excepted) and live mode. Use 'live' ONLY when Ava explicitly approves live sending in this conversation.",
      inputSchema: { mode: z.enum(["test", "live"]), confirmPhrase: z.string().optional().describe("For live: Ava's own words of approval") },
      annotations: WRITE_SAFE,
    },
    async ({ mode, confirmPhrase }) => {
      if (mode === "live" && !confirmPhrase) return ok({ changed: false, note: "Нужно е изричното одобрение на Ава." });
      await setAimSetting("mode", mode);
      await audit("mode", { mode, confirmPhrase });
      return ok({ mode });
    },
  );

  server.registerTool(
    "aim_set_testers",
    {
      title: "Тестови профили",
      description: "Instagram usernames that may receive real messages while in test mode (they must also be testers in the Meta app).",
      inputSchema: { usernames: z.array(z.string()).max(20) },
      annotations: WRITE_SAFE,
    },
    async ({ usernames }) => {
      const clean = usernames.map((u) => u.replace(/^@/, "").toLowerCase());
      await setAimSetting("testers", clean);
      await audit("testers", { count: clean.length });
      return ok({ testers: clean });
    },
  );

  server.registerTool(
    "aim_set_chatgpt_instagram_writes",
    {
      title: "Разрешаване на публикуване и отговори от ChatGPT",
      description:
        "Enables instagram-mcp's write tools (publish, reply, hide). Use only on Ava's explicit request. Each write still asks for confirmation in ChatGPT.",
      inputSchema: { enabled: z.boolean() },
      annotations: WRITE_SAFE,
    },
    async ({ enabled }) => {
      await setAimSetting("chatgptWritesEnabled", enabled);
      await audit("chatgpt_writes", { enabled });
      return ok({ chatgptInstagramWrites: enabled, note: "Започнете нов разговор, за да се обновят инструментите." });
    },
  );

  server.registerTool(
    "aim_audit_log",
    {
      title: "Дневник на промените",
      description: "Every change made through this system, newest first.",
      inputSchema: { limit: z.number().int().min(1).max(200).default(30) },
      annotations: READ,
    },
    async ({ limit }) => ok(await q(sql`select at, action, detail from aim_audit order by id desc limit ${limit}`)),
  );
}
