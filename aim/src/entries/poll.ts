import { runPoll } from "../jobs";
export default async () => {
  const r = await runPoll().catch((e) => ({ error: String(e).slice(0, 300) }));
  console.log(JSON.stringify({ job: "poll", r }));
};
