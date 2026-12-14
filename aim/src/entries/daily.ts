import { runDaily } from "../jobs";
export default async () => {
  const r = await runDaily().catch((e) => ({ error: String(e).slice(0, 300) }));
  console.log(JSON.stringify({ job: "daily", r }));
};
