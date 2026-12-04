"""Checkpoints and context from the existing macOS tracker database."""

import json
import os
import sqlite3
import subprocess
import time
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path, PureWindowsPath
from uuid import uuid4


class StorageError(Exception):
    """An error that can be shown by the MCP integration."""


def database_path():
    directory = os.environ.get("ZAKLADKA_TRACKER_DIR")
    if directory:
        return Path(directory).expanduser().resolve() / "tracker.sqlite3"
    return Path.home() / "Library/Application Support/Zakladka/tracker.sqlite3"


def iso_time(milliseconds):
    return datetime.fromtimestamp(milliseconds / 1000, timezone.utc).isoformat(
        timespec="milliseconds"
    ).replace("+00:00", "Z")


def snapshot_resources(snapshot):
    if not isinstance(snapshot, dict):
        raise StorageError("Снимок трекера должен быть объектом JSON.")
    if type(snapshot.get("captured_at_ms")) is not int:
        raise StorageError("В снимке требуется captured_at_ms в миллисекундах Unix.")
    if not isinstance(snapshot.get("items"), list):
        raise StorageError("В снимке требуется список items.")
    if not isinstance(snapshot.get("warnings"), list) or not all(
        isinstance(warning, str) for warning in snapshot["warnings"]
    ):
        raise StorageError("В снимке требуется список строк warnings.")
    resources = []
    seen = set()
    for item in snapshot["items"]:
        if not isinstance(item, dict):
            raise StorageError("Элемент снимка должен быть объектом JSON.")
        for field in ("bundle_id", "app_name", "window_title", "project", "file_path", "url"):
            if item.get(field) is not None and not isinstance(item[field], str):
                raise StorageError(f"Поле снимка {field} должно быть строкой.")
        for kind, field in (("file", "file_path"), ("url", "url")):
            value = item.get(field)
            if value and (kind, value) not in seen:
                title = (PureWindowsPath(value).name if kind == "file"
                         else item.get("window_title") or value)
                resources.append({"kind": kind, "title": title, "value": value})
                seen.add((kind, value))
    return resources


class BookmarkStore:
    def __init__(self, db_path=None, tracker_command=None):
        self.db_path = Path(db_path or database_path()).expanduser().resolve()
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        binary = os.environ.get("ZAKLADKA_TRACKER_BIN")
        tracker = (Path(binary).expanduser().resolve() if binary else
                   Path(__file__).resolve().parents[1] / "tracker/.build/tracker")
        self.tracker_command = list(tracker_command) if tracker_command else [str(tracker)]
        with self.connection() as db:
            db.execute("PRAGMA journal_mode=WAL")
            columns = db.execute("PRAGMA table_info(checkpoints)").fetchall()
            required = {"id", "created_at", "note", "snapshot", "resources", "source"}
            if columns and (
                not required.issubset({column["name"] for column in columns})
                or not any(column["name"] == "id" and column["type"].upper() == "TEXT"
                           and column["pk"] == 1 for column in columns)
            ):
                raise StorageError("Существующая таблица checkpoints имеет другую схему. "
                                   "Требуется согласовать миграцию перед подключением.")
            db.execute("""
                CREATE TABLE IF NOT EXISTS checkpoints (
                    id TEXT PRIMARY KEY NOT NULL,
                    created_at TEXT NOT NULL,
                    note TEXT NOT NULL,
                    snapshot TEXT NOT NULL,
                    resources TEXT NOT NULL,
                    source TEXT NOT NULL CHECK (source IN ('tracker', 'demo_fixture'))
                )
            """)
            db.execute("CREATE INDEX IF NOT EXISTS checkpoints_created_at "
                       "ON checkpoints(created_at DESC, id DESC)")

    @contextmanager
    def connection(self):
        db = sqlite3.connect(self.db_path, timeout=5)
        db.row_factory = sqlite3.Row
        try:
            with db:
                yield db
        finally:
            db.close()

    def capture_snapshot(self):
        try:
            result = subprocess.run(
                [*self.tracker_command, "snapshot"],
                env={**os.environ, "ZAKLADKA_TRACKER_DIR": str(self.db_path.parent)},
                capture_output=True, encoding="utf-8", timeout=15, check=False,
            )
        except subprocess.TimeoutExpired as exc:
            raise StorageError("Трекер не вернул снимок за 15 секунд.") from exc
        except (OSError, UnicodeError) as exc:
            raise StorageError(f"Не удалось вызвать трекер: {exc}") from exc
        if result.returncode:
            detail = result.stderr.strip() or f"код завершения {result.returncode}"
            raise StorageError(f"Снимок не получен: {detail}")
        try:
            snapshot = json.loads(result.stdout)
        except ValueError as exc:
            raise StorageError("Трекер вернул некорректный JSON.") from exc
        snapshot_resources(snapshot)
        return snapshot

    def save_checkpoint(self, note):
        """Capture at call time, then atomically save the confirmed note and snapshot."""
        if not isinstance(note, str) or not note.strip():
            raise StorageError("Заметка должна содержать текст.")
        snapshot = self.capture_snapshot()
        checkpoint = {
            "id": str(uuid4()), "created_at": iso_time(time.time_ns() // 1_000_000),
            "note": note, "resources": snapshot_resources(snapshot), "source": "tracker",
        }
        with self.connection() as db:
            db.execute(
                "INSERT INTO checkpoints(id,created_at,note,snapshot,resources,source) "
                "VALUES(?,?,?,?,?,?)",
                (checkpoint["id"], checkpoint["created_at"], note,
                 json.dumps(snapshot, ensure_ascii=False),
                 json.dumps(checkpoint["resources"], ensure_ascii=False), "tracker"),
            )
        return {**checkpoint, "warnings": snapshot["warnings"]}

    @staticmethod
    def _checkpoint(row):
        if row is None:
            return None
        return {"id": row["id"], "created_at": row["created_at"], "note": row["note"],
                "resources": json.loads(row["resources"]), "source": row["source"],
                "warnings": json.loads(row["snapshot"])["warnings"]}

    def get_checkpoint(self, checkpoint_id=None):
        with self.connection() as db:
            if checkpoint_id is None:
                row = db.execute("SELECT * FROM checkpoints ORDER BY created_at DESC, rowid DESC LIMIT 1").fetchone()
            else:
                row = db.execute("SELECT * FROM checkpoints WHERE id=?", (checkpoint_id,)).fetchone()
        return self._checkpoint(row)

    def get_snapshot(self, checkpoint_id):
        with self.connection() as db:
            row = db.execute("SELECT snapshot FROM checkpoints WHERE id=?", (checkpoint_id,)).fetchone()
        return json.loads(row["snapshot"]) if row else None

    def get_recent_context(self, minutes=60, *, now_ms=None):
        if type(minutes) is not int or not 1 <= minutes <= 1440:
            raise StorageError("minutes должно быть целым числом от 1 до 1440.")
        now = time.time_ns() // 1_000_000 if now_ms is None else now_ms
        start = now - minutes * 60_000
        warnings = []
        with self.connection() as db:
            # Keep tracker state, history, and checkpoints in one consistent read transaction.
            db.execute("BEGIN")
            tables = {r[0] for r in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}
            checkpoints = [self._checkpoint(r) for r in db.execute(
                "SELECT * FROM checkpoints WHERE created_at BETWEEN ? AND ? "
                "ORDER BY created_at DESC, rowid DESC LIMIT 10", (iso_time(start), iso_time(now)),
            )]
            latest = self._checkpoint(db.execute(
                "SELECT * FROM checkpoints WHERE created_at <= ? "
                "ORDER BY created_at DESC, rowid DESC LIMIT 1", (iso_time(now),),
            ).fetchone())
            rows = []
            if "tracker_activity" in tables:
                rows = db.execute(
                    "SELECT * FROM tracker_activity WHERE started_at_ms <= ? AND ended_at_ms >= ? "
                    "ORDER BY started_at_ms DESC, id DESC", (now, start),
                ).fetchall()
            else:
                warnings.append("Журнал tracker_activity пока отсутствует.")
            state = (db.execute("SELECT paused FROM tracker_state WHERE id=1").fetchone()
                     if "tracker_state" in tables else None)
        groups = {}
        for row in rows:
            key = row["bundle_id"], row["project"]
            group = groups.setdefault(key, {
                "app": row["app_name"], "bundle_id": row["bundle_id"], "project": row["project"],
                "files": [], "tabs": [], "duration_seconds": 0, "session_count": 0,
                "last_active_at": iso_time(min(row["ended_at_ms"], now)),
            })
            group["duration_seconds"] += max(
                0, min(row["ended_at_ms"], now) - max(row["started_at_ms"], start)
            ) / 1000
            group["session_count"] += 1
            if row["file_path"] and row["file_path"] not in group["files"]:
                group["files"].append(row["file_path"])
            if row["url"] and all(tab["url"] != row["url"] for tab in group["tabs"]):
                group["tabs"].append({"title": row["window_title"] or row["url"], "url": row["url"]})
        paused = bool(state["paused"]) if state else None
        return {
            "checkpoints": checkpoints, "tracking_enabled": paused is False,
            "period_minutes": minutes, "from": iso_time(start), "to": iso_time(now),
            "sessions": list(groups.values()), "last_checkpoint": latest,
            "tracking_status": {"paused": paused, "process_running": None}, "warnings": warnings,
        }
