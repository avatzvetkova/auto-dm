import { instagramCallback } from "../oauth";
import { guard } from "./guard";
export default guard(async (req: Request) => instagramCallback(new URL(req.url)));
