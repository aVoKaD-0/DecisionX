"""JSON bridge for the TypeScript MCP backend. Each invocation handles one operation."""

import argparse
import json
import sqlite3
import sys
from pathlib import Path

from .store import BookmarkStore, StorageError, database_path


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--db", help="Absolute path to the shared tracker.sqlite3")
    parser.add_argument("--tracker", help="Absolute path to the built tracker binary")
    parser.add_argument("operation", choices=("save_checkpoint", "get_recent_context", "get_checkpoint",
                                              "get_snapshot", "database_path"))
    args = parser.parse_args()
    try:
        if args.operation == "database_path":
            path = Path(args.db).expanduser().resolve() if args.db else database_path()
            result = {"db_path": str(path)}
        else:
            payload = json.load(sys.stdin.buffer)
            if not isinstance(payload, dict):
                raise StorageError("Ожидается объект JSON в stdin.")
            tracker_command = None
            if args.tracker:
                # Python fixtures implement the same stdout and exit-code contract as the binary.
                tracker_command = ([sys.executable, args.tracker] if Path(args.tracker).suffix == ".py"
                                   else [args.tracker])
            store = BookmarkStore(args.db, tracker_command)
            if args.operation == "save_checkpoint":
                result = store.save_checkpoint(payload.get("note"))
            elif args.operation == "get_recent_context":
                result = store.get_recent_context(payload.get("minutes", 60))
            elif args.operation == "get_checkpoint":
                result = store.get_checkpoint(payload.get("checkpoint_id"))
            else:
                checkpoint_id = payload.get("checkpoint_id")
                if not isinstance(checkpoint_id, str) or not checkpoint_id:
                    raise StorageError("Укажите checkpoint_id для чтения снимка.")
                result = store.get_snapshot(checkpoint_id)
        output = json.dumps(result, ensure_ascii=False, allow_nan=False) + "\n"
        sys.stdout.buffer.write(output.encode("utf-8"))
    except (StorageError, ValueError, OSError, sqlite3.Error) as exc:
        message = json.dumps({"error": str(exc)}, ensure_ascii=False) + "\n"
        sys.stderr.buffer.write(message.encode("utf-8"))
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
