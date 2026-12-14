import { randomBytes } from "node:crypto";
import { audit, ensureSchema } from "./schema";
import { env } from "./env";
import { getMetaApp, setMetaApp } from "./settings";
import { appSecretIsValid } from "./meta";
import { ownerAccount } from "./instagram";

/**
 * One page that finishes the Meta connection without any dashboard password:
 *  1. the App Secret is pasted once and accepted only after Meta confirms it belongs to our app;
 *  2. "Вход с Facebook" opens Meta's own login dialog, where @ava.tzvetkova is chosen.
 * Neither step can be abused by a stranger: a wrong secret is refused by Meta, and a login that
 * does not share @ava.tzvetkova is refused by the callback.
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
    : `<section>
         <h2>Ключ на приложението</h2>
         <label for="secret">App Secret</label>
         <input id="secret" type="password" autocomplete="off" spellcheck="false" placeholder="Поставяне с Command + V">
         <p id="msg" role="status" aria-live="polite"></p>
       </section>`;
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
${
  meta
    ? ""
    : `<script nonce="${nonce}">
const i=document.getElementById('secret'),m=document.getElementById('msg');let busy=false;
async function send(v){ if(busy)return; busy=true; m.className=''; m.textContent='Проверявам при Meta…';
  try{ const r=await fetch('/aim/setup/secret',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({secret:v.trim()})});
    const j=await r.json(); if(j.ok){ m.className='ok'; m.textContent='Ключът е потвърден от Meta и е записан.'; i.value=''; setTimeout(()=>location.reload(),900);}
    else { m.className='err'; m.textContent=j.message||'Ключът не беше приет.'; i.value=''; }
  }catch(e){ m.className='err'; m.textContent='Няма връзка. Опитайте отново.'; }
  busy=false; }
i.addEventListener('paste',e=>{ e.preventDefault(); const v=(e.clipboardData.getData('text')||''); i.value='•'.repeat(Math.min(v.trim().length,40)); send(v); });
i.focus();
</script>`
}
</body></html>`;
  return new Response(body, {
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "content-security-policy": `default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'; connect-src 'self'; form-action 'none'; frame-ancestors 'none'; base-uri 'none'`,
    },
  });
}

const json = (b: unknown, status = 200) =>
  new Response(JSON.stringify(b), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });

export async function saveSecret(req: Request, fetchImpl: typeof fetch = fetch): Promise<Response> {
  await ensureSchema();
  if (req.method !== "POST") return json({ ok: false }, 405);
  const origin = req.headers.get("origin");
  if (origin && origin !== new URL(env().PUBLIC_URL).origin) return json({ ok: false }, 403);
  const body = (await req.json().catch(() => ({}))) as { secret?: unknown };
  const secret = typeof body.secret === "string" ? body.secret.trim() : "";
  if (!/^[0-9a-f]{32}$/i.test(secret)) {
    return json({ ok: false, message: "Това не изглежда като App Secret (32 знака, цифри и букви от a до f). Нищо не е записано." });
  }
  if (!(await appSecretIsValid(secret, fetchImpl))) {
    await audit("setup.secret_rejected", {});
    return json({ ok: false, message: "Meta не потвърди този ключ за приложението. Нищо не е записано." });
  }
  await setMetaApp(env().META_APP_ID, secret);
  await audit("setup.secret_saved", { appId: env().META_APP_ID });
  return json({ ok: true });
}
