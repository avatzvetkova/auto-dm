import { runCommentRules } from "../jobs";
export default async () => {
  const r = await runCommentRules().catch((e) => ({ error: String(e).slice(0, 300) }));
  console.log(JSON.stringify({ job: "comments", r }));
};
