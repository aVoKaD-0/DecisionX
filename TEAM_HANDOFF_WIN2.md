# DecisionX — передача от Windows 2 (восстановление рабочего места)

Дата: 4 декабря 2026, около 20:00 МСК. Ветка: `feat/windows2-restore`.

## Что готово

Модуль [restore/restore.ts](restore/restore.ts) на TypeScript, без внешних зависимостей. Он реализует план и восстановление по контракту Mac 1 (`get_restore_plan` → `restore_workspace(plan_id, targets_text)`).

| Функция | Что делает |
|---|---|
| `snapshotToResources(snapshot)` | JSON `tracker snapshot` → `Resource[]`. `file_path` → `file` (подпись — имя файла), `url` → `url` (подпись — `window_title` или URL). Элементы только с приложением отбрасываются. Дубликаты по `(kind, value)` убираются. URL — только `http`/`https`, путь — только абсолютный. |
| `new RestorePlanner({ opener })` | Хранит планы в памяти, срок жизни плана по умолчанию 10 минут. |
| `planner.createPlan(checkpoint)` | `Checkpoint` → `RestorePlan` (`plan_id`, `checkpoint_id`, `targets_text`, `resources`). Ничего не открывает. |
| `planner.restore(planId, targetsText)` | Открывает оставшиеся в карточке строки. Возвращает `RestoreResult`. |
| `MacOpener` | `/usr/bin/open <путь>` и `/usr/bin/open [-a "Google Chrome"] <url>` через `execFile`, без shell. |
| `DryRunOpener` | Тестовый режим: ничего не запускает, `simulated: true`, `opened: []`. |
| `WindowsOpener`, `createSystemOpener()` | Ручная проверка на Windows (`explorer.exe`) и выбор исполнителя по ОС. |

### Правила восстановления

- Строка, которой нет в плане, отклоняет **весь** запрос (`RestoreError`, код `foreign_target`). Ничего не открывается, план остаётся рабочим.
- Повторы и пустые строки в `targets_text` игнорируются, CRLF понимается.
- План исполняется один раз, в том числе при параллельном вызове: `plan_already_used`. Неизвестный — `plan_not_found`, просроченный — `plan_expired`, пустой выбор — `nothing_selected`.
- Перед открытием каждого ресурса проверка: URL `http`/`https`; файл существует и обычный; исполняемые (`.app`, `.command`, `.sh`, `.exe`, `.webloc` и т. п., а также файл без расширения с битом `x`) не открываются — `open` их запустил бы.
- Ошибка одного ресурса попадает в `failed`, остальные открываются.

## Проверено

- `npm test` в `restore/` на Windows (Node 26): 19 тестов прошли, 1 пропущен (бит исполнения — только macOS/Linux).
- `npx tsc --noEmit` — без ошибок (strict, `erasableSyntaxOnly`).
- `node try-restore.ts` — сквозной прогон «снимок → план → восстановление» в тестовом режиме.
- **Не проверено:** реальное открытие на Mac (`MacOpener`), вызов из backend Mac 1, карточка в VoiceOS.

## Общая фикстура

- [restore/fixtures/tracker-snapshot.json](restore/fixtures/tracker-snapshot.json) — снимок в формате трекера: один файл VS Code, две вкладки Chrome, дубль вкладки и элемент только с Telegram.
- [restore/fixtures/checkpoint.json](restore/fixtures/checkpoint.json) — тот же чекпоинт в формате `Checkpoint` Mac 1 (UUID, заметка «остановился на том, что не работает авторизация», три ресурса).

Предлагаю Windows 1 и Mac 1 использовать эти два файла для проверки стыка.

## Как подключить к backend Mac 1

```ts
import { createSystemOpener, RestorePlanner, snapshotToResources } from "./restore.ts";

const planner = new RestorePlanner({ opener: createSystemOpener({ browserApp: "Google Chrome" }) });

// saveCheckpoint: resources = snapshotToResources(JSON.parse(stdout трекера))
async getRestorePlan(checkpointId?: string) {
  const checkpoint = await storage.getCheckpoint(checkpointId); // Windows 1
  if (!checkpoint) throw new Error("Сохранённых закладок пока нет");
  return planner.createPlan(checkpoint);
}
async restoreWorkspace(planId: string, targetsText: string) {
  return planner.restore(planId, targetsText);
}
```

Файл копируется в `integrations/voiceos/src/` как есть; локальные типы `Resource`/`Checkpoint`/`RestorePlan`/`RestoreResult` заменить импортом из `backend.ts`. Импорт с расширением `.ts` — для запуска тестов через type stripping; при сборке `tsc` в проекте Mac 1 поменять на `.js` по его `tsconfig`.

## Ручная проверка на демо-Mac (вместе с Mac 2)

```sh
cd restore
node try-restore.ts                                   # фикстура, тестовый режим
.build/tracker snapshot | node try-restore.ts -       # настоящий снимок, тестовый режим (путь к трекеру свой)
.build/tracker snapshot | node try-restore.ts - --open --browser "Google Chrome"   # реально открыть
```

Нужен Node 22.18+ (type stripping включён по умолчанию). Для `npm test`/`tsc` — `npm install` в `restore/`.

## Открытые вопросы

| С кем | Вопрос |
|---|---|
| Mac 1 | Код `integrations/voiceos/` ещё не в репозитории. Нужно сверить с планировщиком демо-адаптера: что значит «устаревший план» (у меня — срок жизни 10 минут), удаляет ли карточка строки или передаёт исходный список. |
| Mac 1 + Windows 1 | ID чекпоинта: UUID (как в схеме инструмента Mac 1) или `INTEGER` (как у Windows 1). Предлагаю `id TEXT` с UUID — манифест не меняется. |
| Mac 1 + Windows 1 | Кто вызывает `snapshotToResources`: при сохранении (в чекпоинте лежат готовые `resources`) или при чтении сырого `snapshot`. Модулю всё равно, функция одна. |
| Mac 2 | URL открывать в Chrome явно (`--browser "Google Chrome"`) или в браузере по умолчанию. |
