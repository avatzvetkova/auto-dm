import { saveSecret } from "../setup";
import { guard } from "./guard";
export default guard(async (req: Request) => saveSecret(req));
