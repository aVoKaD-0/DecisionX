# DecisionX — передача от Windows 2 (план и открытие)

Дата: 4 декабря 2026, около 20:40 МСК. Последняя ветка: `feat/windows2-card-limit` (от `main` `a3c06b5`).

**Статус на `a3c06b5` + эта ветка:** Mac 1 подключил `RestoreService` в `LiveBackend`. `npm run build`, `npm run verify` (6 проверок, включая живой backend на SQLite), `npm run test:restore` (27 прошли, 1 пропущен — только macOS) и тесты `storage` проходят на Windows.

## Что изменилось по TEAM_INTEGRATION.md

- **Модуль внутри сборки VoiceOS.** `restore/` перенесён в [integrations/voiceos/src/restore.ts](integrations/voiceos/src/restore.ts). Типы берутся из `backend.ts`. `tsc` собирает `dist/restore.js`, поэтому `prepare:voiceos` копирует его в установленную копию без доработок.
- **Готовая реализация двух методов `DecisionBackend`.** `RestoreService` даёт `getRestorePlan(checkpointId?)` и `restoreWorkspace(planId, targetsText)`. Хранилище передаётся функцией `loadCheckpoint`.
- **Чекпоинт без ресурсов** даёт ошибку `no_resources` уже в `get_restore_plan`, до карточки и до открытия. Нет закладки — `checkpoint_not_found` с подсказкой «Сначала скажите „Запомни: …“».
- **Лимиты.** В плане не больше 5 ресурсов: столько строк показывает карточка `server.ts` (`slice(0, 5)`). Тест сверяет это число с `server.ts` и упадёт, если карточку изменят. `targets_text` не длиннее 8000 символов (лимит схемы `restore_workspace`). Карточка и план всегда содержат один и тот же начальный поднабор. Сколько не поместилось — поле `omitted_count`.
- **Невалидные ресурсы не попадают в карточку:** URL не `http(s)`, относительный путь, значение с переводом строки.
- **`MacOpener`** умеет `fileApp` (например `"Visual Studio Code"`) и `browserApp` (`"Google Chrome"`). Без опций — даже в `new MacOpener()` из `LiveBackend` — берёт их из `DECISIONX_FILE_APP` и `DECISIONX_BROWSER_APP`. `createSystemOpener()` дополнительно читает `DECISIONX_DRY_RUN=1`.

## Mac 1 — как подключить в LiveBackend

```ts
import { createSystemOpener, RestoreService } from "./restore.js";

// Один экземпляр на процесс MCP: планы живут в памяти.
const restore = new RestoreService({
  opener: createSystemOpener(),            // DECISIONX_DRY_RUN=1 → без открытия
  loadCheckpoint: (checkpointId) =>        // null, если записи нет
    storage("get_checkpoint", checkpointId ? { checkpoint_id: checkpointId } : {}),
});

class LiveBackend implements DecisionBackend {
  readonly mode = "live" as const;
  getRestorePlan(id?: string) { return restore.getRestorePlan(id); }
  restoreWorkspace(planId: string, text: string) { return restore.restoreWorkspace(planId, text); }
  // saveCheckpoint / getRecentContext — через python -m storage (Windows 1)
}
```

`storage(op, payload)` — вызов `python -m storage --db <tracker.sqlite3> --tracker <bin> <op>` с JSON в stdin, как описано в TEAM_INTEGRATION.md. `get_checkpoint` возвращает `{id, created_at, note, resources, source, warnings}`. Лишнее поле `warnings` модулю не мешает.

Ошибки модуля — `RestoreError` с полем `code` и русским `message`. Текущий `register()` в `server.ts` уже показывает `message` пользователю.

## Правила (как в демо-адаптере Mac 1)

- Строка не из плана отклоняет весь вызов (`foreign_target`). Ничего не открывается, план остаётся рабочим.
- Повторы и пустые строки игнорируются, CRLF понимается.
- План исполняется один раз, в том числе при параллельном вызове (`plan_already_used`). Неизвестный план — `plan_not_found`, старше 10 минут — `plan_expired`. В памяти хранится до 100 планов.
- План строится по UUID один раз. Новая закладка между карточкой и подтверждением его не меняет.
- Перед открытием каждого ресурса: URL только `http(s)`; файл существует и обычный; исполняемые (`.app`, `.command`, `.sh`, `.exe`, `.webloc`…, файл без расширения с битом `x`) не открываются.
- Ошибка одного ресурса попадает в `failed`, остальные открываются. В тестовом режиме `simulated: true`, `opened: []`.

## Проверено на Windows

- `npm run test:restore`: 27 тестов прошли, 1 пропущен (бит исполнения — только macOS). В том числе сквозной: общий снимок Windows 1 → фейковый трекер → `python -m storage save_checkpoint` → `get_checkpoint` → `RestoreService` → новая закладка → исполнение старого плана с `DryRunOpener`.
- `npm run typecheck:restore`, `npm run build` и `npm run verify` (каркас Mac 1, деморежим) прошли.
- **Не проверено:** реальное открытие через `MacOpener` на демо-Mac, LiveBackend, карточка в VoiceOS.

## Демо-Mac (вместе с Mac 2)

```sh
cd integrations/voiceos
npm run test:restore                                          # Node 22.18+
node test/try-restore.ts                                       # фикстура, без открытия
../../tracker/.build/tracker snapshot | node test/try-restore.ts -             # настоящий снимок, без открытия
../../tracker/.build/tracker snapshot | node test/try-restore.ts - --open --browser "Google Chrome"
```

Проверить, каким приложением macOS откроет файл. Если не VS Code — задать `DECISIONX_FILE_APP="Visual Studio Code"` в окружении MCP.
