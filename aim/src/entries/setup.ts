import { setupPage } from "../setup";
import { guard } from "./guard";
export default guard(async () => setupPage());
