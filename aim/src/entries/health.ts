import { guard } from "./guard";
export default guard(async () => new Response(JSON.stringify({ ok: true, service: "avasolis-social-manager" }), { headers: { "content-type": "application/json" } }));
