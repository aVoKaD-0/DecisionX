import Foundation
import SQLite3

@main
struct TrackerTests {
    static func main() throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: false)
        defer { try? FileManager.default.removeItem(at: directory) }
        let path = directory.appendingPathComponent("tracker.sqlite3").path
        let store = try Store(path: path)
        let controller = try Store(path: path)
        let running = try store.state()

        let code = Item(bundle_id: "com.microsoft.VSCode", app_name: "Code", window_title: "тест.swift")
        let browser = Item(bundle_id: "com.google.Chrome", app_name: "Chrome", url: "https://swift.org/")
        var recorder = ActivityRecorder(store: store)

        func record(_ item: Item?, _ milliseconds: Int64, state: State = running) throws {
            try recorder.record(item, at: milliseconds, uptime: UInt64(milliseconds) * 1_000_000, state: state)
        }

        try record(code, 1_000)
        try record(code, 6_000)
        try record(browser, 11_000)
        try record(nil, 16_000)
        try record(browser, 21_000)
        try record(browser, 60_000)
        try controller.setPaused(true)
        try record(browser, 65_000)
        try controller.setPaused(false)
        try record(browser, 70_000)
        try record(browser, 75_000, state: store.state())
        try record(browser, 80_000, state: store.state())

        var db: OpaquePointer?
        precondition(sqlite3_open_v2(path, &db, SQLITE_OPEN_READONLY, nil) == SQLITE_OK)
        defer { sqlite3_close(db) }
        var stmt: OpaquePointer?
        let query = "SELECT started_at_ms, ended_at_ms FROM tracker_activity ORDER BY id"
        precondition(sqlite3_prepare_v2(db, query, -1, &stmt, nil) == SQLITE_OK)
        defer { sqlite3_finalize(stmt) }
        var intervals: [[Int64]] = []
        while sqlite3_step(stmt) == SQLITE_ROW {
            intervals.append([sqlite3_column_int64(stmt, 0), sqlite3_column_int64(stmt, 1)])
        }
        precondition(intervals == [[1_000, 6_000], [11_000, 11_000], [21_000, 21_000],
                                   [60_000, 60_000], [75_000, 80_000]])

        let policy = Policy(allowed_browser_domains: ["swift.org", "tbank.ru"],
                            blocked_browser_domains: ["private.swift.org"], blocked_bundle_ids: ["com.example.Secret"])
        precondition(policy.publicURL("https://swift.org/documentation?token=abc#anchor") == "https://swift.org/documentation")
        for value in ["https://swift.org.example.com/", "https://private.swift.org/",
                      "https://tbank.ru/", "chrome://settings", "https://secret@swift.org"] {
            precondition(policy.publicURL(value) == nil, value)
        }
        precondition(policy.blocks("COM.EXAMPLE.SECRET"))
        precondition(policy.blocks("com.1password.1password"))
        try checkChromePrivateWindow()
        print("Tracker storage and privacy checks passed.")
    }

    static func checkChromePrivateWindow() throws {
        let fixture = """
        function fakeApplication() {
            const tab = {url: () => 'https://swift.org/', title: () => 'Swift'};
            return {windows: () => [
                {mode: () => 'incognito', activeTab: () => { throw Error('Read private tab') },
                 tabs: () => { throw Error('Read private tabs') }},
                {mode: () => 'normal', activeTab: () => tab, tabs: () => [tab]}
            ]};
        }
        """
        for mode in ["active", "all"] {
            let process = Process()
            let output = Pipe()
            process.executableURL = URL(fileURLWithPath: "/usr/bin/osascript")
            let script = Capture.chromeScript.replacingOccurrences(of: "Application(", with: "fakeApplication(")
            process.arguments = ["-l", "JavaScript", "-e", fixture + "\n" + script, mode]
            process.standardOutput = output
            try process.run()
            let data = output.fileHandleForReading.readDataToEndOfFile()
            process.waitUntilExit()
            precondition(process.terminationStatus == 0)
            let result = try JSONSerialization.jsonObject(with: data) as? [String: [[String: String]]]
            let expected: [[String: String]] = mode == "active" ? [] : [["url": "https://swift.org/", "title": "Swift"]]
            precondition(result?["tabs"] == expected)
        }
    }
}
