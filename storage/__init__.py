"""SQLite storage for the shared Zakladka backend."""

from .store import BookmarkStore, StorageError, database_path

__all__ = ["BookmarkStore", "StorageError", "database_path"]
