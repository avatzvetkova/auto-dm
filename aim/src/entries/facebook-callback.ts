import { facebookCallback } from "../oauth";
import { guard } from "./guard";
export default guard(async (req: Request) => facebookCallback(new URL(req.url)));
