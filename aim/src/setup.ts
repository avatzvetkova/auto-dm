import { randomBytes } from "node:crypto";
import { ensureSchema } from "./schema";
import { env } from "./env";
import { getMetaApp } from "./settings";
import { ownerAccount } from "./instagram";

/**
 * Status page for the Meta connection. The App Secret lives only in Netlify (META_APP_SECRET,
 * secret value); "Вход с Facebook" opens Meta's own login dialog, where @ava.tzvetkova is chosen.
 * A login that does not share @ava.tzvetkova is refused by the callback.
 */

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

export async function setupPage(): Promise<Response> {
  await ensureSchema();
  const meta = await getMetaApp();
  const owner = await ownerAccount().catch(() => undefined);
  const nonce = randomBytes(16).toString("base64");
  const base = env().PUBLIC_URL;

  const secretBlock = meta
    ? `<p class="ok">Връзката с приложението в Meta е настроена.</p>`
    : `<p class="err">Липсва META_APP_SECRET в Netlify (Environment variables, секретна стойност).</p>`;
  const connectBlock = !meta
    ? ""
    : owner
      ? `<p class="ok">Свързан профил: @${esc(owner.account.username)}. Режимът е тестов.</p>
         <p><a class="btn secondary" href="${base}/aim/connect">Свързване отново</a></p>`
      : `<p><a class="btn" href="${base}/aim/connect">Вход с Facebook</a></p>`;

  const body = `<!doctype html><html lang="bg"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>Свързване на @${esc(env().OWNER_IG_USERNAME)}</title>
<style nonce="${nonce}">
 body{font-family:system-ui,-apple-system,sans-serif;max-width:36rem;margin:3rem auto;padding:0 1.2rem;line-height:1.55;color:#1d1d1f}
 h1{font-size:1.35rem} h2{font-size:1.05rem;margin-top:1.6rem}
 label{display:block;font-weight:600;margin:.6rem 0 .3rem}
 input{width:100%;box-sizing:border-box;font-size:1.05rem;padding:.75rem;border:3px solid #2e7d32;border-radius:.5rem}
 input:focus{outline:3px solid #1b5e20;outline-offset:2px}
 .btn{display:inline-block;background:#1877f2;color:#fff;padding:.8rem 1.3rem;border-radius:.5rem;text-decoration:none;font-weight:600}
 .btn.secondary{background:#e4e6eb;color:#1d1d1f}
 .ok{color:#1b5e20;font-weight:600} .err{color:#b3261e;font-weight:600}
 @media (prefers-color-scheme:dark){body{background:#111;color:#eee}.btn.secondary{background:#333;color:#eee}}
</style></head><body>
<h1>Свързване на @${esc(env().OWNER_IG_USERNAME)}</h1>
${secretBlock}
${connectBlock}

</body></html>`;
  return new Response(body, {
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "content-security-policy": `default-src 'none'; style-src 'nonce-${nonce}'; script-src 'none'; connect-src 'none'; form-action 'none'; frame-ancestors 'none'; base-uri 'none'`,
    },
  });
}

