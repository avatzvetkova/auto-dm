import { describe, expect, it } from "vitest";
import { writeFileSync } from "node:fs";
import { checkReply, guessCategory, referralReasons, similarity } from "../src/style";
import { INTERVIEW, INTERVIEW_THREAD, MUST_FAIL, OTHER_CATEGORIES } from "./communication.data";

const report: string[] = [];

describe("communication quality: 23 replies under one interview post", () => {
  it("every reply passes the hard rules and no reply repeats an earlier one", () => {
    expect(INTERVIEW_THREAD.length).toBeGreaterThanOrEqual(20);
    expect(guessCategory(INTERVIEW.caption)).toBe("interview");
    const previous: string[] = [];
    report.push(`## Интервю: ${INTERVIEW.caption}\n`, "| # | Коментар | Предложен отговор | Проверка |", "|---|---|---|---|");
    INTERVIEW_THREAD.forEach((t, i) => {
      const issues = checkReply(t.reply, { previous, comment: t.comment, names: ["Мария", "ivan_88"] });
      const blocks = issues.filter((x) => x.severity === "block");
      expect(blocks, `#${i + 1} ${t.reply}`).toEqual([]);
      const refer = referralReasons(t.comment);
      for (const r of t.refer ?? []) expect(refer, t.comment).toContain(r);
      const flag = [refer.length ? `за Ава (${refer.join(", ")})` : "", ...issues.map((x) => x.message)].filter(Boolean).join("; ") || "чисто";
      report.push(`| ${i + 1} | ${t.comment} | ${t.reply} | ${flag} |`);
      previous.push(t.reply);
    });
  });

  it("all pairs of replies are clearly different", () => {
    let max = 0;
    for (let i = 0; i < INTERVIEW_THREAD.length; i++)
      for (let j = i + 1; j < INTERVIEW_THREAD.length; j++) max = Math.max(max, similarity(INTERVIEW_THREAD[i].reply, INTERVIEW_THREAD[j].reply));
    expect(max).toBeLessThan(0.4);
    const openers = INTERVIEW_THREAD.map((t) => t.reply.split(/\s+/).slice(0, 2).join(" ").toLowerCase());
    const counts = openers.reduce<Record<string, number>>((m, o) => ((m[o] = (m[o] ?? 0) + 1), m), {});
    expect(Math.max(...Object.values(counts))).toBeLessThanOrEqual(2);
    report.push(`\nНай-голямо сходство между два отговора: ${max.toFixed(2)} (праг за блокиране 0.55).`);
  });
});

describe("communication quality: other kinds of publications", () => {
  it("personal, listing, humor, emotional, critical, ambiguous and similar comments", () => {
    const previous: string[] = [];
    report.push("\n## Други видове публикации\n", "| Вид | Коментар | Предложен отговор | Проверка |", "|---|---|---|---|");
    for (const t of OTHER_CATEGORIES) {
      const issues = checkReply(t.reply, { previous, comment: t.comment });
      expect(issues.filter((x) => x.severity === "block"), t.reply).toEqual([]);
      const refer = referralReasons(t.comment);
      for (const r of t.refer ?? []) expect(refer).toContain(r);
      report.push(`| ${t.category} | ${t.comment} | ${t.reply} | ${[refer.length ? `за Ава (${refer.join(", ")})` : "", ...issues.map((x) => x.message)].filter(Boolean).join("; ") || "чисто"} |`);
      previous.push(t.reply);
    }
    expect(guessCategory("Тристаен апартамент в Лозенец, 112 кв. м")).toBe("listing");
  });
});

describe("forbidden forms are always caught", () => {
  it.each(MUST_FAIL)("$code: $reply", ({ reply, code, names }) => {
    expect(checkReply(reply, { names }).map((i) => i.code)).toContain(code);
  });

  it("a near-copy of an earlier reply is blocked", () => {
    const issues = checkReply("Радвам се, че мисълта е стигнала ясно до всички.", { previous: [INTERVIEW_THREAD[0].reply] });
    expect(issues.map((i) => i.code)).toContain("repeat");
  });

  it("writes the review report", () => {
    report.push(`\n## Задължително уловени грешки\n`, ...MUST_FAIL.map((m) => `- „${m.reply}“ → ${m.code}`));
    writeFileSync("tests/communication-report.md", `# Проверка на качеството на отговорите\n\n${report.join("\n")}\n`);
  });
});
