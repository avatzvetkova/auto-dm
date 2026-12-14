import { register } from "../oauth";
import { guard } from "./guard";
export default guard(async (req: Request) => (req.method === "POST" ? register(req) : new Response(null, { status: 405 })));
