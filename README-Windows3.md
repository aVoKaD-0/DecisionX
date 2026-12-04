# Закладка · Windows 3

Модуль сохраняет реплики в SQLite и отправляет выбранную сессию локальной модели для короткого итога на русском. Требуется Python 3.11 или новее. Для хранения достаточно стандартной библиотеки.

## Проверка на Windows

```powershell
python -m server.conversation_demo --self-check
python -m server.conversation_demo --baseline-only
```

Для прогона с моделью запусти [Ollama для Windows](https://ollama.com/download/windows) и выполни команды в корне проекта.

```powershell
ollama pull qwen2.5:0.5b
python -m server.conversation_demo
```

## Прогон на демо-Mac

Запусти [Ollama для macOS](https://ollama.com/download/mac) и выполни команды из корня проекта.

```bash
python3 -m server.conversation_demo --self-check
ollama pull qwen2.5:0.5b
python3 -m server.conversation_demo
```

Скрипт печатает ответы, время первого и двух последующих запросов к модели. Чтобы первый замер включал загрузку весов в память, перед прогоном выгрузи модель командой `ollama stop qwen2.5:0.5b`. Пример использует временную базу с пятью вымышленными репликами.

## Результат проверки на коротком русском транскрипте

Проверяем три факта. После входа возникает ошибка 401. Причину нашли в поле `exp` и локальном времени в `token.py`. Следующий шаг — перейти на UTC и запустить `test_token.py`.

| Вариант | Время обработки | Качество на примере |
| --- | ---: | --- |
| Последние две реплики | 0,0007 мс, медиана 1000 запусков | 1 из 3. Передаёт следующий шаг и упоминает файл, опускает ошибку 401 и причину. |
| Qwen2.5 0.5B | Замер ожидается | Требуется прогон. Ollama в среде проверки недоступна, подключение к `127.0.0.1:11434` отклонено. |

## Подключение к проекту

TypeScript запускает `python3 -m server.conversation_cli --db <абсолютный-путь> <операция>` из корня проекта или из установленной копии с пакетом `server`. Передаёт тот же абсолютный путь к `tracker.sqlite3`, что и в `python3 -m storage --db`. Путь по умолчанию можно узнать через `python3 -m storage database_path`. Модуль создаёт таблицу `conversation_turns` и индекс.

| Операция | Объект JSON в stdin | Объект JSON в stdout |
| --- | --- | --- |
| `append_turn` | `session_id`, `speaker`, `text`, необязательный `event_id` | `session_id`, `turn_id` |
| `get_turns` | `session_id` | `session_id`, `turns` в порядке записи |
| `summarize_session` | `session_id` | `session_id`, `summary` |

На каждый вызов приходится один объект JSON в UTF-8. При ошибке обработки CLI возвращает код 1 и объект `{"error":"..."}` в stderr. `append_turn` и `get_turns` работают без Ollama. Ошибку `summarize_session` можно обработать отдельно от сохранения чекпоинта и восстановления рабочего места.

```bash
DB_PATH='/path/to/tracker.sqlite3'
printf '%s\n' '{"session_id":"demo-auth","speaker":"Данила","text":"Проверить срок действия токена","event_id":"demo-1"}' \
  | python3 -m server.conversation_cli --db "$DB_PATH" append_turn
printf '%s\n' '{"session_id":"demo-auth"}' \
  | python3 -m server.conversation_cli --db "$DB_PATH" get_turns
```

В Python эти же операции доступны напрямую.

```python
from server.conversation import ConversationStore, summarize

store = ConversationStore(db_path)  # тот же путь, который использует MCP-сервер
store.append(session_id, speaker, text, event_id=event_id)
summary = summarize(store.turns(session_id))
```

`session_id` объединяет реплики одного разговора. `event_id` можно передать, если источник даёт стабильный ID реплики. Повтор с тем же ID в той же сессии возвращает ID уже сохранённой строки. Без `event_id` каждое поступление считается новой репликой.

JSON выше описывает вход нашего CLI. Mac 1 уточняет, какие поля доступны от VoiceOS. Для полного транскрипта адаптер последовательно записывает завершённые реплики. Если доступна только подтверждённая голосовая заметка, адаптер передаёт её как одну реплику и явно обозначает источник в интерфейсе. Сервер модели запускается на том же компьютере, что и Python-модуль.

Все запросы модуля к модели идут на `127.0.0.1`. Для сессий длиннее 8000 символов в JSON модуль возвращает явную ошибку, а сохранённые реплики по-прежнему доступны через `turns`.
