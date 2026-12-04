import json
import os
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from datetime import datetime
from pathlib import Path
from unittest.mock import patch
from uuid import UUID

from storage import BookmarkStore, StorageError, database_path


FIXTURES = Path(__file__).with_name("fixtures")
ROOT = Path(__file__).resolve().parents[2]


class StorageTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.path = (Path(temporary.name) / "tracker.sqlite3").resolve()
        self.store = BookmarkStore(self.path)
        self.snapshot = json.loads((FIXTURES / "snapshot.json").read_text("utf-8"))

    def save(self, note="Тест падает из-за таймзоны"):
        with patch.object(self.store, "capture_snapshot", return_value=self.snapshot):
            return self.store.save_checkpoint(note)

    def test_uuid_checkpoint_resources_and_full_snapshot_survive_restart(self):
        self.snapshot["items"].append(dict(self.snapshot["items"][1]))
        self.snapshot["warnings"] = ["Accessibility is disabled."]
        self.snapshot["extra"] = {"preserve": True}
        checkpoint = self.save()
        self.assertEqual(str(UUID(checkpoint["id"])), checkpoint["id"])
        self.assertEqual([r["kind"] for r in checkpoint["resources"]], ["file", "url", "url"])
        self.assertEqual(checkpoint["resources"][0]["title"], "test_token.py")
        reopened = BookmarkStore(self.path)
        self.assertEqual(reopened.get_checkpoint(checkpoint["id"]), checkpoint)
        self.assertEqual(reopened.get_snapshot(checkpoint["id"]), self.snapshot)
        new = self.save("Следующий шаг")
        self.assertEqual(reopened.get_checkpoint()["id"], new["id"])
        self.assertEqual(reopened.get_checkpoint(checkpoint["id"]), checkpoint)

    def test_context_reads_tracker_milliseconds_and_clips_period(self):
        now = self.snapshot["captured_at_ms"]
        with self.store.connection() as db:
            db.executescript((FIXTURES / "tracker.sql").read_text("utf-8"))
            rows = [
                (now - 70_000, now - 50_000, "code", "VS Code", "main.py", "demo", "/demo/main.py", None),
                (now - 40_000, now - 30_000, "code", "VS Code", "main.py", "demo", "/demo/main.py", None),
                (now - 25_000, now - 10_000, "chrome", "Chrome", "Docs", None, None, "https://docs.python.org"),
                (now - 5_000, now + 5_000, "code", "VS Code", "main.py", "demo", "/demo/main.py", None),
                (now, now, "telegram", "Telegram", None, None, None, None),
            ]
            db.executemany("INSERT INTO tracker_activity(started_at_ms,ended_at_ms,bundle_id,"
                           "app_name,window_title,project,file_path,url) VALUES(?,?,?,?,?,?,?,?)", rows)
        context = self.store.get_recent_context(1, now_ms=now)
        sessions = {s["app"]: s for s in context["sessions"]}
        self.assertEqual(sessions["VS Code"]["duration_seconds"], 25)
        self.assertEqual(sessions["Chrome"]["duration_seconds"], 15)
        self.assertEqual(sessions["Telegram"]["duration_seconds"], 0)
        self.assertEqual(sessions["VS Code"]["files"], ["/demo/main.py"])
        self.assertEqual(sessions["VS Code"]["session_count"], 3)
        self.assertTrue(context["tracking_enabled"])
        self.assertIsNone(context["tracking_status"]["process_running"])
        with self.store.connection() as db:
            db.execute("UPDATE tracker_state SET paused=1")
            self.assertEqual(db.execute("SELECT COUNT(*) FROM tracker_activity").fetchone()[0], 5)
        self.assertFalse(self.store.get_recent_context(1, now_ms=now)["tracking_enabled"])

    def test_empty_context_and_checkpoint_older_than_period(self):
        empty = self.store.get_recent_context()
        self.assertEqual(empty["checkpoints"], [])
        self.assertEqual(empty["sessions"], [])
        self.assertIsNone(empty["last_checkpoint"])
        self.assertIsNone(empty["tracking_status"]["paused"])
        checkpoint = self.save()
        now = int(datetime.fromisoformat(
            checkpoint["created_at"].replace("Z", "+00:00")).timestamp() * 1000) + 120_000
        context = self.store.get_recent_context(1, now_ms=now)
        self.assertEqual(context["checkpoints"], [])
        self.assertEqual(context["last_checkpoint"], checkpoint)
        self.assertIsNone(self.store.get_checkpoint("missing"))

    def test_snapshot_process_failures_leave_checkpoint_count_unchanged(self):
        cases = [
            subprocess.CompletedProcess([], 1, "", "Tracker is paused."),
            subprocess.CompletedProcess([], 0, "bad-json", ""),
            subprocess.CompletedProcess([], 0, '{"items": []}', ""),
        ]
        for result in cases:
            with self.subTest(result=result), patch("storage.store.subprocess.run", return_value=result):
                with self.assertRaises(StorageError):
                    self.store.save_checkpoint("note")
        with patch("storage.store.subprocess.run", side_effect=subprocess.TimeoutExpired([], 15)):
            with self.assertRaises(StorageError):
                self.store.save_checkpoint("note")
        self.assertIsNone(self.store.get_checkpoint())
        with self.assertRaises(StorageError):
            self.store.save_checkpoint("  ")
        for minutes in (True, 0, 1441, 1.5, "60"):
            with self.assertRaises(StorageError):
                self.store.get_recent_context(minutes)

    def test_real_subprocess_receives_snapshot_argument_and_database_directory(self):
        script = self.path.parent / "fake_tracker.py"
        script.write_text(
            "import json, os, sys\n"
            "assert sys.argv[1:] == ['snapshot']\n"
            f"assert os.environ['ZAKLADKA_TRACKER_DIR'] == {str(self.path.parent)!r}\n"
            f"print({json.dumps(self.snapshot)!r})\n", encoding="utf-8",
        )
        store = BookmarkStore(self.path, tracker_command=[sys.executable, str(script)])
        self.assertEqual(len(store.save_checkpoint("Русская заметка")["resources"]), 3)

    def test_json_bridge_reads_the_same_database(self):
        checkpoint = self.save()
        process = subprocess.run(
            [sys.executable, "-m", "storage", "--db", str(self.path), "get_checkpoint"],
            cwd=ROOT, input=json.dumps({"checkpoint_id": checkpoint["id"]}),
            encoding="utf-8", capture_output=True, check=True, timeout=15,
        )
        self.assertEqual(json.loads(process.stdout), checkpoint)
        self.assertEqual(process.stderr, "")
        with patch.dict(os.environ, {"ZAKLADKA_TRACKER_DIR": str(self.path.parent)}):
            self.assertEqual(database_path(), self.path)

    def test_concurrent_writes_preserve_other_components_tables(self):
        with self.store.connection() as db:
            db.execute("CREATE TABLE conversation_turns(id INTEGER PRIMARY KEY, text TEXT)")
            db.execute("INSERT INTO conversation_turns(text) VALUES('Сохранённая реплика')")
        with patch.object(self.store, "capture_snapshot", return_value=self.snapshot):
            with ThreadPoolExecutor(max_workers=4) as executor:
                checkpoints = list(executor.map(self.store.save_checkpoint,
                                                [f"Заметка {i}" for i in range(8)]))
        self.assertEqual(len({cp["id"] for cp in checkpoints}), 8)
        with self.store.connection() as db:
            self.assertEqual(db.execute("SELECT COUNT(*) FROM checkpoints").fetchone()[0], 8)
            self.assertEqual(db.execute("SELECT text FROM conversation_turns").fetchone()[0], "Сохранённая реплика")

    def test_incompatible_existing_schema_keeps_saved_data(self):
        legacy = self.path.parent / "legacy.sqlite3"
        with closing(sqlite3.connect(legacy)) as db:
            with db:
                db.execute("CREATE TABLE checkpoints(id INTEGER PRIMARY KEY, note TEXT)")
                db.execute("INSERT INTO checkpoints VALUES(1, 'Старая заметка')")
        with self.assertRaises(StorageError):
            BookmarkStore(legacy)
        with closing(sqlite3.connect(legacy)) as db:
            self.assertEqual(db.execute("SELECT note FROM checkpoints").fetchone()[0], "Старая заметка")


if __name__ == "__main__":
    unittest.main()
