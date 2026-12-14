import { runWeekly } from "../jobs";
export default async () => {
  const r = await runWeekly().catch((e) => ({ error: String(e).slice(0, 300) }));
  console.log(JSON.stringify({ job: "weekly", r }));
};
