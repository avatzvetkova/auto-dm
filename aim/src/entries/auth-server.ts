import { authServerMetadata } from "../oauth";
import { guard } from "./guard";
export default guard(async () => authServerMetadata());
