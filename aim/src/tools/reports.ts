import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { sql } from "drizzle-orm";
import { z } from "zod";
import { q } from "../db";
import { instagramContext } from "../instagram";
import { buildReport } from "../reports";
import { ok, fail, READ } from "./util";

export function registerReportTools(server: McpServer) {
  server.registerTool(
    "aim_report",
    {
      title: "Седмичен или месечен отчет",
      description:
        "Use this for analytics: reach, views, engagement, saves and shares, Reels vs posts, demographics, best posting hours (Sofia time), comparison with the previous period and enquiries per post. Present it to Ava in Bulgarian prose following ava-humanizer.",
      inputSchema: { period: z.enum(["week", "month"]).default("week") },
      annotations: { ...READ, openWorldHint: true },
    },
    async ({ period }) => {
      const ctx = await instagramContext(false);
      if (!ctx) return fail("Instagram още не е свързан.");
      return ok(await buildReport(ctx, period === "week" ? 7 : 30));
    },
  );

  server.registerTool(
    "aim_saved_reports",
    {
      title: "Запазени автоматични отчети",
      description: "Reports generated automatically every Monday morning.",
      inputSchema: { limit: z.number().int().min(1).max(12).default(4) },
      annotations: READ,
    },
    async ({ limit }) => ok(await q(sql`select at, detail from aim_audit where action = 'report.weekly' order by id desc limit ${limit}`)),
  );
}
