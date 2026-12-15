import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { registerAuthTools } from "@ig/tools/authTools";
import { registerProfileTools } from "@ig/tools/profileTools";
import { registerInsightsTools } from "@ig/tools/insightsTools";
import { registerCommentTools } from "@ig/tools/commentTools";
import { registerPublishTools } from "@ig/tools/publishTools";
import { registerMessagingTools } from "@ig/tools/messagingTools";
import { ensureSchema } from "./schema";
import { getAimSettings } from "./settings";
import { instagramContext } from "./instagram";
import { registerSystemTools } from "./tools/system";
import { registerRuleTools } from "./tools/rules";
import { registerMessageTools } from "./tools/messages";
import { registerLeadTools } from "./tools/leads";
import { registerContentTools } from "./tools/content";
import { registerReportTools } from "./tools/reports";
import { registerReplyTools } from "./tools/replies";

export const INSTRUCTIONS = `avasolis-social-manager: личните профили на Ава Цветкова, Instagram @ava.tzvetkova и Facebook профил Ava Tzvetkova (професионален режим).
Корпоративните профили и страници на AvaSOLIS не се управляват оттук.
1. Започвай с aim_status. Новите кампании, правила и публикации са НЕАКТИВНИ или ЧЕРНОВИ.
2. Преди всеки отговор на коментар извикай aim_get_post_context и разбери публикацията, тона, нишката и предишните отговори на Ава. Ако липсва съществен контекст, не измисляй: остави чернова за преглед или попитай.
3. Пиши по уменията ava-profile, ava-communication-style и ava-humanizer: първо лице единствено число, без ти/Вие, без имена и поздрави, без тирета, хаштагове, телефон и рекламни добавки.
4. Запазвай отговорите с aim_save_reply_drafts, поправяй всичко маркирано като block. Режим B е по подразбиране: изпращане само след одобрение на Ава.
5. Преговори, комисиони, оплаквания, лични данни, конфиденциални имоти, правни и спорни теми винаги отиват при Ава.
6. Активиране, реален режим и публикуване само с изричното ѝ одобрение. При „спри“ използвай aim_emergency_stop.
7. Facebook личен профил: Meta не позволява API за коментари, съобщения и публикуване. Отговорите се подготвят за копиране; Ава ги публикува сама.`;

/**
 * Builds the MCP server: instagram-mcp's own tools (unchanged, backed by the database token)
 * plus the avasolis-instagram-manager tools.
 */
export async function buildServer(): Promise<McpServer> {
  await ensureSchema();
  const settings = await getAimSettings();
  const server = new McpServer({ name: "avasolis-social-manager", version: "1.0.0" }, { instructions: INSTRUCTIONS });

  registerSystemTools(server);
  registerRuleTools(server);
  registerMessageTools(server);
  registerLeadTools(server);
  registerContentTools(server);
  registerReportTools(server);
  registerReplyTools(server);

  const ctx = await instagramContext(settings.chatgptWritesEnabled && settings.mode === "live").catch(() => undefined);
  if (ctx) {
    registerAuthTools(server, ctx);
    registerProfileTools(server, ctx);
    registerInsightsTools(server, ctx);
    registerCommentTools(server, ctx);
    registerPublishTools(server, ctx);
    registerMessagingTools(server, ctx);
  }
  return server;
}

/** Stateless Streamable HTTP: one server per request, JSON responses (fits serverless functions). */
export async function handleMcp(req: Request): Promise<Response> {
  const server = await buildServer();
  const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  await server.connect(transport);
  try {
    return await transport.handleRequest(req);
  } finally {
    // Response body is already materialised in JSON mode.
    void server.close();
  }
}
