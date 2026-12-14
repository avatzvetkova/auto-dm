/**
 * Quality gates for every reply written on Ava's behalf (ava-communication-style + ava-humanizer).
 * These checks do not write replies; ChatGPT writes them. They catch what must never go out:
 * direct address (ти/Вие), names and usernames, em dashes, hashtags, emoji, phone numbers,
 * repetition of earlier replies, and topics that must always be referred to Ava.
 */

export type Category = "personal" | "professional" | "listing" | "interview" | "humor" | "emotional" | "critical";

export interface Issue {
  code: string;
  severity: "block" | "review";
  message: string;
}

const L = "(?<!\\p{L})";
const R = "(?!\\p{L})";
const word = (alts: string) => new RegExp(`${L}(?:${alts})${R}`, "iu");

/** Second-person pronouns, formal and informal. */
const PRONOUNS = word("ти|теб|тебе|твой|твоя|твоят|твое|твоите|вие|ви|вас|ваш|вашия|вашият|ваша|вашата|ваше|вашето|ваши|вашите");
/**
 * Common second-person verb endings (present -ш / -те, imperatives). Heuristic: flags for review,
 * because a few first-person plural or impersonal forms can look similar.
 */
const SECOND_PERSON_VERBS = word(
  "сте|имаш|имате|можеш|можете|искаш|искате|знаеш|знаете|мислиш|мислите|казваш|казвате|правиш|правите|пишеш|пишете|виж|вижте|пиши|пишете|кажи|кажете|заповядай|заповядайте|благодаря ти|благодаря ви",
);
const GREETINGS = word("здравей|здравейте|здрасти|привет|скъпа|скъпи|мила|мили|миличка|душичка|сладурче");
const EM_DASH = /[–—]|\s-\s/;
const HASHTAG = /(^|\s)#[\p{L}\d_]+/u;
const EMOJI = /\p{Extended_Pictographic}/u;
const PHONE = /(\+?359|0)[\s-]?8[789][\s\d-]{7,}/;
const AI_CLICHES = word(
  "страхотно|невероятно|вълнуващо|безценно|пътешествие|в крайна сметка|важно е да се отбележи|няма как да не|от сърце благодаря|благодаря от сърце|абсолютно|определено|изцяло съм съгласна",
);

/** Topics that must always go to Ava, never answered automatically. */
const REFER: Array<[string, RegExp]> = [
  ["negotiation", /(отстъпк|пазарл|последн\p{L}* цена|крайн\p{L}* цена|по-ниска цена|намален|discount|negotiat|торг|скидк)/iu],
  ["commission", /(комисион|commission|комиссия)/iu],
  ["complaint", /(оплакван|измам|лъжа|скандал|жалба|complain|scam|fraud|жалоб|обман)/iu],
  ["legal", /(договор|нотариус|адвокат|съд|ипотек|данък|legal|contract|lawyer|tax|договор|нотариус)/iu],
  ["viewing", /(оглед|кога може да видя|viewing|visit|просмотр)/iu],
  ["personal_data", /(егн|лична карта|паспорт|iban|банкова сметка)/iu],
];

export function referralReasons(text: string): string[] {
  return REFER.filter(([, re]) => re.test(text)).map(([k]) => k);
}

export interface CheckContext {
  /** Usernames/names visible in the conversation; they must not be repeated. */
  names?: string[];
  /** Earlier replies by Ava under the same publication, and other drafts in the same batch. */
  previous?: string[];
  /** The comment being answered (to detect mechanical repetition of it). */
  comment?: string;
}

export function checkReply(text: string, ctx: CheckContext = {}): Issue[] {
  const issues: Issue[] = [];
  const t = text.trim();
  if (!t) return [{ code: "empty", severity: "block", message: "Празен отговор." }];
  if (PRONOUNS.test(t)) issues.push({ code: "direct_address", severity: "block", message: "Пряко обръщение (ти/Вие и сродни)." });
  if (SECOND_PERSON_VERBS.test(t))
    issues.push({ code: "second_person_verb", severity: "review", message: "Вероятна глаголна форма във второ лице." });
  if (GREETINGS.test(t)) issues.push({ code: "greeting", severity: "block", message: "Поздрав или фамилиарно обръщение." });
  for (const n of ctx.names ?? []) {
    const clean = n.replace(/^@/, "").trim();
    if (clean.length >= 3 && new RegExp(`${L}@?${escape(clean)}${R}`, "iu").test(t))
      issues.push({ code: "name", severity: "block", message: `Споменато име или потребител: ${clean}.` });
  }
  if (/@[\w.]{3,}/.test(t)) issues.push({ code: "mention", severity: "block", message: "Отбелязване с @." });
  if (EM_DASH.test(t)) issues.push({ code: "dash", severity: "block", message: "Тире." });
  if (HASHTAG.test(t)) issues.push({ code: "hashtag", severity: "block", message: "Хаштаг." });
  if (EMOJI.test(t)) issues.push({ code: "emoji", severity: "review", message: "Емоджи (само ако е наистина уместно)." });
  if (PHONE.test(t)) issues.push({ code: "phone", severity: "block", message: "Телефонен номер." });
  if (/!{2,}|\?{2,}/.test(t)) issues.push({ code: "punctuation", severity: "block", message: "Повторени удивителни или въпросителни." });
  if (AI_CLICHES.test(t)) issues.push({ code: "cliche", severity: "review", message: "Изкуствен или клиширан израз." });
  if (/(AvaSOLIS|avasolis\.com|поздрави,|с уважение)/i.test(t) && !/https?:\/\//.test(t))
    issues.push({ code: "signature", severity: "review", message: "Подпис или рекламна добавка." });

  if (ctx.comment && similarity(t, ctx.comment) > 0.6)
    issues.push({ code: "echo", severity: "block", message: "Механично повтаря коментара." });
  let best = 0;
  for (const p of ctx.previous ?? []) best = Math.max(best, similarity(t, p), containment(t, p) > 0.75 ? 0.6 : 0);
  if (best > 0.55) issues.push({ code: "repeat", severity: "block", message: "Почти еднакъв с предишен отговор." });
  else if (best > 0.4) issues.push({ code: "similar", severity: "review", message: "Твърде близък до предишен отговор." });
  const opener = firstWords(t, 2);
  const sameOpeners = (ctx.previous ?? []).filter((p) => firstWords(p, 2) === opener).length;
  if (opener && sameOpeners >= 2) issues.push({ code: "opener", severity: "review", message: `Същото начало „${opener}“ вече е използвано ${sameOpeners} пъти.` });
  return issues;
}

function escape(s: string) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function norm(s: string) {
  return s
    .toLowerCase()
    .replace(/https?:\/\/\S+/g, " ")
    .replace(/[^\p{L}\d\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function firstWords(s: string, n: number) {
  return norm(s).split(" ").slice(0, n).join(" ");
}

function shingles(s: string): Set<string> {
  const w = norm(s).split(" ").filter(Boolean);
  const out = new Set<string>();
  for (let i = 0; i < w.length; i++) {
    out.add(w[i]);
    if (i + 1 < w.length) out.add(`${w[i]} ${w[i + 1]}`);
  }
  return out;
}

/** Share of the shorter text that also appears in the longer one (catches near-copies with an added clause). */
export function containment(a: string, b: string): number {
  const A = shingles(a);
  const B = shingles(b);
  if (!A.size || !B.size) return 0;
  let inter = 0;
  for (const x of A) if (B.has(x)) inter++;
  return inter / Math.min(A.size, B.size);
}

/** Jaccard similarity on words and word pairs (0 = different, 1 = identical). */
export function similarity(a: string, b: string): number {
  const A = shingles(a);
  const B = shingles(b);
  if (!A.size || !B.size) return 0;
  let inter = 0;
  for (const x of A) if (B.has(x)) inter++;
  return inter / (A.size + B.size - inter);
}

/** First guess of a publication's nature from its caption; Ava's per-post instruction overrides it. */
export function guessCategory(caption: string): Category {
  const c = caption.toLowerCase();
  if (/(интервю|bnt|бнт|btv|бтв|nova|нова тв|подкаст|podcast|в ефир|гостувах|interview)/iu.test(c)) return "interview";
  if (/(продава|под наем|кв\.? ?м|спалн|апартамент|къща|офис|парцел|за продажба|for sale|for rent)/iu.test(c)) return "listing";
  if (/(пазар|цени|анализ|инвестиц|ипотек|лихв|тенденц|market|прогноза)/iu.test(c)) return "professional";
  if (/(смях|шега|майтап|хумор|😂|🤣|😄)/u.test(c)) return "humor";
  if (/(мама|майка ми|загуба|липсва|спомен|сбогувам|тъга|болка)/iu.test(c)) return "emotional";
  return "personal";
}

/** Short notes on each tone, handed to ChatGPT together with the publication context. */
export const TONE_GUIDE: Record<Category, string> = {
  personal: "Естествено, топло, спонтанно, с фин хумор където е уместно; без прекалена интимност.",
  professional: "Аналитично, точно, уверено. Пазя позицията си; не се съгласявам автоматично; без измислени факти.",
  listing: "Полезно и фактологично. Само проверени данни за имота; никакви цени, наличност или условия, които не са дадени.",
  interview: "Отговарям в контекста на темата от интервюто и на това, което действително съм казала.",
  humor: "Остроумно, спонтанно, с ирония; разпознавам шегата и не я приемам буквално.",
  emotional: "Сдържано и чувствително; без клишета, съвети и мотивационни фрази.",
  critical: "Спокойно, умно, уверено. Не се извинявам и не отстъпвам автоматично; спорното отива за преглед.",
};
