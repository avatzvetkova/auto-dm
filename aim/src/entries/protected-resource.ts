import { protectedResourceMetadata } from "../oauth";
import { guard } from "./guard";
export default guard(async () => protectedResourceMetadata());
