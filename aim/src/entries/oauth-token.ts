import { token } from "../oauth";
import { guard } from "./guard";
export default guard(async (req: Request) => (req.method === "POST" ? token(req) : new Response(null, { status: 405 })));
