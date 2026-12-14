import { authorize } from "../oauth";
import { guard } from "./guard";
export default guard(async (req: Request) => authorize(new URL(req.url)));
