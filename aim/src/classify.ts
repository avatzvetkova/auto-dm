/**
 * Language detection and enquiry classification for Bulgarian, English and Russian.
 * Deterministic keyword rules: transparent, free, and easy for Ava to adjust.
 */

export type Lang = "bg" | "ru" | "en" | "unknown";
export type Intent = "buy" | "sell" | "rent" | "valuation" | "investment" | "viewing" | "listing";

const CYR = /[Ѐ-ӿ]/;
// Letters that exist in Russian but not in Bulgarian, and Russian-only words.
const RU_ONLY = /[ыэё]|(?<!\p{L})(что|сколько|можно|какая|какой|пожалуйста|здравствуйте|квартира|продается|продаётся|снять|интересует)(?!\p{L})/iu;
// Bulgarian-specific letters/words (ъ in the middle of words, common BG function words).
const BG_ONLY = /[ъ]|(?<!\p{L})(какво|колко|може ли|моля|здравейте|апартамент|цената|продава|наем|интересува|имам|искам|къща|този|тази)(?!\p{L})/iu;

export function detectLanguage(text: string): Lang {
  const t = text.toLowerCase();
  if (!/[a-zа-яЀ-ӿ]/i.test(t)) return "unknown";
  if (CYR.test(t)) {
    if (RU_ONLY.test(t) && !BG_ONLY.test(t)) return "ru";
    return "bg";
  }
  return /[a-z]/.test(t) ? "en" : "unknown";
}

const PATTERNS: Record<Intent, RegExp> = {
  buy: /(купувам|купя|купуване|за покупка|търся (апартамент|имот|къща)|buy|buying|purchase|купить|покупк)/i,
  sell: /(продавам|да продам|продажба на мо|искам да продам|имам (апартамент|имот|къща) за продан|sell|selling|продать|продаю)/i,
  rent: /(наем|под наем|наемам|отдавам|rent|rental|lease|аренд|снять|сдать)/i,
  valuation: /(оценка|колко струва|пазарна цена|valuation|appraisal|how much is my|оценк|сколько стоит)/i,
  investment: /(инвести|доходност|възвръщаемост|invest|yield|roi|инвестиц|доходность)/i,
  viewing: /(оглед|да видя|да разгледам|посещение|viewing|visit|see the (flat|apartment|property)|просмотр|посмотреть)/i,
  listing: /(цена|колко е|още информация|детайли|линк|price|how much|details|info|link|цену|подробн|ссылк)/i,
};

export function classifyIntents(text: string): Intent[] {
  return (Object.keys(PATTERNS) as Intent[]).filter((k) => PATTERNS[k].test(text));
}

/** Short excerpt for the lead list; long texts are cut, nothing else is stored. */
export function excerpt(text: string, max = 140): string {
  const clean = text.replace(/\s+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}
