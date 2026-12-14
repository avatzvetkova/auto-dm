import { handleMcp } from "../mcpServer";
import { requireBearer } from "../oauth";
import { guard } from "./guard";
export default guard(async (req: Request) => {
  if (req.method === "GET") return new Response(null, { status: 405, headers: { allow: "POST" } });
  const denied = await requireBearer(req);
  return denied ?? handleMcp(req);
});
