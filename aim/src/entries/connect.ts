import { startConnect } from "../oauth";
import { guard } from "./guard";
export default guard(async () => startConnect());
