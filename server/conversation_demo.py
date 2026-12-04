"""Run with: python -m server.conversation_demo"""

import argparse
import json
import sqlite3
import subprocess
import sys
from contextlib import closing
from io import BytesIO
from statistics import median
from tempfile import TemporaryDirectory
from time import perf_counter
from unittest.mock import patch

from .conversation import DEFAULT_MODEL, ConversationStore, summarize

SAMPLE = (
    ("Данила", "После входа в auth-service сервер отвечает 401, хотя пароль верный."),
    ("Лена", "Проверила: токен создаётся, но JWT middleware отклоняет его по полю exp."),
    ("Данила", "Нашёл причину в token.py: используем локальное время вместо UTC."),
    ("Лена", "Давай заменим локальное время на UTC и запустим test_token.py."),
    ("Данила", "Договорились. Ничего ещё не менял. Сначала поправлю token.py."),
)


def self_check():
    with TemporaryDirectory() as directory:
        db_path = f"{directory}/zakladka.db"
        with closing(sqlite3.connect(db_path)) as db, db:
            db.execute("CREATE TABLE checkpoints (id INTEGER PRIMARY KEY, note TEXT)")
            db.execute("INSERT INTO checkpoints (note) VALUES ('keep')")

        store = ConversationStore(db_path)
        first = store.append("one", "Данила", "Реплика 1", event_id="one")
        store.append("two", "Лена", "Другая сессия", event_id="one")
        store.append("one", "Лена", "Реплика 2")
        assert store.append("one", "Данила", "Реплика 1", event_id="one") == first
        try:
            store.append("one", "Данила", "Другая реплика", event_id="one")
        except ValueError:
            pass
        else:
            raise AssertionError("Повторный event_id с другим текстом должен отклоняться")

        turns = ConversationStore(db_path).turns("one")
        assert [turn.text for turn in turns] == ["Реплика 1", "Реплика 2"]
        assert len(store.turns("two")) == 1 and not store.turns("missing")
        with closing(sqlite3.connect(db_path)) as db:
            assert db.execute("SELECT note FROM checkpoints").fetchone() == ("keep",)

        with patch("server.conversation.build_opener") as mock_opener:
            opener = mock_opener.return_value
            reply = {"choices": [{"message": {"content": "Русский итог"}, "finish_reason": "stop"}]}
            opener.open.return_value = BytesIO(json.dumps(reply).encode("utf-8"))
            assert summarize(turns) == "Русский итог"
            request = opener.open.call_args.args[0]
            assert request.full_url == "http://127.0.0.1:11434/v1/chat/completions"
            sent_turns = json.loads(json.loads(request.data)["messages"][1]["content"])
            assert sent_turns == [
                {"speaker": "Данила", "text": "Реплика 1"},
                {"speaker": "Лена", "text": "Реплика 2"},
            ]

        def cli(operation, payload):
            return subprocess.run(
                [sys.executable, "-B", "-m", "server.conversation_cli", "--db", db_path, operation],
                input=json.dumps(payload, ensure_ascii=False).encode("utf-8"),
                capture_output=True, timeout=10,
            )

        added = cli("append_turn", {
            "session_id": "one", "speaker": "Данила", "text": "Реплика 3", "event_id": "three",
        })
        assert added.returncode == 0 and not added.stderr, added.stderr
        read = cli("get_turns", {"session_id": "one"})
        assert read.returncode == 0 and not read.stderr, read.stderr
        turns = json.loads(read.stdout)["turns"]
        assert [turn["text"] for turn in turns] == ["Реплика 1", "Реплика 2", "Реплика 3"]
        assert turns[-1]["id"] == json.loads(added.stdout)["turn_id"]

        empty = cli("summarize_session", {"session_id": "missing"})
        assert empty.returncode == 1 and not empty.stdout
        assert json.loads(empty.stderr)["error"] == "В сессии пока нет реплик"
    print("Проверки SQLite, JSON CLI и формата запроса к модели прошли.")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--self-check", action="store_true")
    parser.add_argument("--baseline-only", action="store_true")
    parser.add_argument("--model", default=DEFAULT_MODEL)
    parser.add_argument("--port", type=int, default=11434)
    args = parser.parse_args()
    if args.self_check:
        self_check()
        return 0

    with TemporaryDirectory() as directory:
        store = ConversationStore(f"{directory}/demo.db")
        for speaker, text in SAMPLE:
            store.append("demo-auth", speaker, text)
        turns = store.turns("demo-auth")

    print("Транскрипт")
    for turn in turns:
        print(f"{turn.speaker}: {turn.text}")
    print("\nКритерии: 401 после входа, exp/локальное время, заменить время на UTC и запустить test_token.py.")

    baseline_times = []
    for _ in range(1000):
        start = perf_counter()
        baseline = " ".join(turn.text for turn in turns[-2:])
        baseline_times.append((perf_counter() - start) * 1000)
    print(f"\nПоследние две реплики, медиана 1000 замеров: {median(baseline_times):.4f} мс")
    print(baseline)
    if args.baseline_only:
        return 0

    for label in ("первый запрос", "повторный запрос 1", "повторный запрос 2"):
        start = perf_counter()
        try:
            summary = summarize(turns, model=args.model, port=args.port)
        except (RuntimeError, ValueError) as exc:
            parser.exit(1, f"\n{args.model}: {exc}\n")
        print(f"\n{args.model}, {label}: {perf_counter() - start:.3f} с")
        print(summary)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
