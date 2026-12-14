# Обновяване от GitHub (без автоматични обновявания)

Нищо не се обновява само. Новите версии на auto-dm и instagram-mcp влизат в работа само след проверка.

1. В GitHub, в копието (avatzvetkova/auto-dm или avatzvetkova/instagram-mcp), бутонът
   **Sync fork** изтегля новата версия от оригинала. Това само обновява копието; работещата система
   продължава да използва старата версия.
2. Проверка на съвместимост и сигурност: прегледват се бележките към версията и промените в
   `src/server/db/schema.ts`, `src/lib/validation/*`, `src/server/engine/*` (auto-dm) и
   `src/tools/*`, `src/instagram/*` (instagram-mcp); пускат се `npm test` и `npm run typecheck`
   с новата версия.
3. Само ако всичко минава, номерът на версията (commit) се сменя в `upstream.lock.json`.
   Netlify изгражда системата отново автоматично.
4. Връщане назад: предишният номер се връща в `upstream.lock.json`.

auto-dm се обновява отделно в своя Netlify сайт: след Sync fork Netlify изгражда новата версия.
Затова за auto-dm може да се изключи автоматичното публикуване в Netlify (Deploys > Stop auto publishing)
и да се публикува ръчно след проверката.
