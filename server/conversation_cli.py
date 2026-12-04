"""Read one JSON request from stdin for the local conversation module."""

import argparse
import json
import sqlite3
import sys
from dataclasses import asdict
from pathlib import Path

from .conversation import ConversationStore, summarize


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--db", required=True, help="Absolute path used by the storage CLI")
    parser.add_argument("operation", choices=("append_turn", "get_turns", "summarize_session"))
    args = parser.parse_args()
    try:
        db_path = Path(args.db).expanduser()
        if not db_path.is_absolute():
            raise ValueError("Укажите абсолютный путь к общей базе SQLite в --db.")
        payload = json.load(sys.stdin.buffer)
        if not isinstance(payload, dict):
            raise ValueError("Ожидается объект JSON в stdin.")

        session_id = payload.get("session_id")
        store = ConversationStore(db_path)
        if args.operation == "append_turn":
            turn_id = store.append(session_id, payload.get("speaker"), payload.get("text"),
                                   event_id=payload.get("event_id"))
            result = {"session_id": session_id, "turn_id": turn_id}
        else:
            turns = store.turns(session_id)
            result = {"session_id": session_id}
            if args.operation == "get_turns":
                result["turns"] = [asdict(turn) for turn in turns]
            else:
                result["summary"] = summarize(turns)
    except (ValueError, RuntimeError, OSError, sqlite3.Error) as exc:
        error = json.dumps({"error": str(exc)}, ensure_ascii=False) + "\n"
        sys.stderr.buffer.write(error.encode("utf-8"))
        return 1

    output = json.dumps(result, ensure_ascii=False, allow_nan=False) + "\n"
    sys.stdout.buffer.write(output.encode("utf-8"))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
