import Foundation
import SQLite3

struct TrackerError: LocalizedError {
    let message: String
    init(_ message: String) { self.message = message }
    var errorDescription: String? { message }
}

struct State: Equatable {
    let paused: Bool
    let revision: Int64
}

final class Store {
    private let db: OpaquePointer

    init(path: String) throws {
        var handle: OpaquePointer?
        let flags = SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE | SQLITE_OPEN_FULLMUTEX
        guard sqlite3_open_v2(path, &handle, flags, nil) == SQLITE_OK, let handle else {
            sqlite3_close(handle)
            throw TrackerError("Could not open tracker SQLite database.")
        }
        db = handle
        sqlite3_busy_timeout(db, 3_000)
        try execute("""
            PRAGMA journal_mode = WAL;
            CREATE TABLE IF NOT EXISTS tracker_state (
                id INTEGER PRIMARY KEY CHECK (id = 1),
                paused INTEGER NOT NULL,
                revision INTEGER NOT NULL
            );
            INSERT OR IGNORE INTO tracker_state VALUES (1, 0, 0);
            CREATE TABLE IF NOT EXISTS tracker_activity (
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
            CREATE INDEX IF NOT EXISTS tracker_activity_time
                ON tracker_activity(started_at_ms, ended_at_ms);
            """)
    }

    deinit { sqlite3_close(db) }

    func state() throws -> State {
        try statement("SELECT paused, revision FROM tracker_state WHERE id = 1") { stmt in
            guard sqlite3_step(stmt) == SQLITE_ROW else { throw error() }
            return State(paused: sqlite3_column_int(stmt, 0) != 0,
                         revision: sqlite3_column_int64(stmt, 1))
        }
    }

    func setPaused(_ paused: Bool) throws {
        let value = paused ? 1 : 0
        try execute("UPDATE tracker_state SET paused = \(value), revision = revision + 1 WHERE id = 1 AND paused != \(value)")
    }

    func record(_ item: Item, at timestamp: Int64, extending row: Int64?, when expected: State) throws -> Int64? {
        try execute("BEGIN IMMEDIATE")
        do {
            guard !expected.paused, try state() == expected else {
                try execute("ROLLBACK")
                return nil
            }
            var id: Int64?
            if let row {
                try statement("UPDATE tracker_activity SET ended_at_ms = ? WHERE id = ?") { stmt in
                    sqlite3_bind_int64(stmt, 1, timestamp)
                    sqlite3_bind_int64(stmt, 2, row)
                    try finish(stmt)
                }
                if sqlite3_changes(db) == 1 { id = row }
            }
            if id == nil {
                try statement("""
                    INSERT INTO tracker_activity (started_at_ms, ended_at_ms, bundle_id, app_name, window_title, project, file_path, url)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                    """) { stmt in
                    sqlite3_bind_int64(stmt, 1, timestamp)
                    sqlite3_bind_int64(stmt, 2, timestamp)
                    let fields = [item.bundle_id, item.app_name, item.window_title, item.project, item.file_path, item.url]
                    for (offset, field) in fields.enumerated() {
                        let index = Int32(offset + 3)
                        if let field {
                            let transient = unsafeBitCast(-1, to: sqlite3_destructor_type.self)
                            let length = Int32(field.utf8.count)
                            let result = field.withCString { sqlite3_bind_text(stmt, index, $0, length, transient) }
                            guard result == SQLITE_OK else { throw error() }
                        } else {
                            sqlite3_bind_null(stmt, index)
                        }
                    }
                    try finish(stmt)
                }
                id = sqlite3_last_insert_rowid(db)
            }
            try execute("COMMIT")
            return id
        } catch {
            try? execute("ROLLBACK")
            throw error
        }
    }

    private func statement<T>(_ sql: String, _ body: (OpaquePointer) throws -> T) throws -> T {
        var stmt: OpaquePointer?
        guard sqlite3_prepare_v2(db, sql, -1, &stmt, nil) == SQLITE_OK, let stmt else { throw error() }
        defer { sqlite3_finalize(stmt) }
        return try body(stmt)
    }

    private func execute(_ sql: String) throws {
        guard sqlite3_exec(db, sql, nil, nil, nil) == SQLITE_OK else { throw error() }
    }

    private func finish(_ stmt: OpaquePointer) throws {
        guard sqlite3_step(stmt) == SQLITE_DONE else { throw error() }
    }

    private func error() -> TrackerError {
        TrackerError("SQLite: \(String(cString: sqlite3_errmsg(db)))")
    }
}

struct ActivityRecorder {
    private var previous: (item: Item, row: Int64, timestamp: Int64, uptime: UInt64, state: State)?
    private let store: Store

    init(store: Store) {
        self.store = store
    }

    mutating func record(_ item: Item?, at timestamp: Int64, uptime: UInt64, state: State) throws {
        guard let item, !state.paused else {
            previous = nil
            return
        }
        var row: Int64?
        if let previous, previous.item == item, previous.state == state,
           timestamp >= previous.timestamp, timestamp - previous.timestamp <= 8_000,
           uptime >= previous.uptime, uptime - previous.uptime <= 8_000_000_000 {
            row = previous.row
        }
        if let id = try store.record(item, at: timestamp, extending: row, when: state) {
            previous = (item, id, timestamp, uptime, state)
        } else {
            previous = nil
        }
    }
}
