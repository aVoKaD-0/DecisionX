-- Schema from tracker/Sources/Store.swift, including its millisecond timestamps.
CREATE TABLE tracker_state (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    paused INTEGER NOT NULL,
    revision INTEGER NOT NULL
);
INSERT INTO tracker_state VALUES (1, 0, 0);
CREATE TABLE tracker_activity (
    id INTEGER PRIMARY KEY,
    started_at_ms INTEGER NOT NULL,
    ended_at_ms INTEGER NOT NULL,
    bundle_id TEXT NOT NULL,
    app_name TEXT NOT NULL,
    window_title TEXT,
    project TEXT,
    file_path TEXT,
    url TEXT
);
