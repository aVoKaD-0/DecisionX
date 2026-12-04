import ApplicationServices
import Darwin
import Foundation

private let environment = ProcessInfo.processInfo.environment
private let arguments = Array(CommandLine.arguments.dropFirst())
private let commands = ["run", "snapshot", "pause", "resume", "status"]

private func printJSON<T: Encodable>(_ value: T) throws {
    let encoder = JSONEncoder()
    encoder.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
    try FileHandle.standardOutput.write(contentsOf: encoder.encode(value))
    try FileHandle.standardOutput.write(contentsOf: Data([10]))
}

private struct Status: Encodable {
    let paused: Bool
    let accessibility: Bool
    let database: String
}

private func run() throws {
    if arguments.isEmpty || arguments == ["--help"] {
        print("""
            Usage: tracker <run|snapshot|pause|resume|status>
            Environment: ZAKLADKA_TRACKER_DIR (state directory)
            """)
        return
    }
    guard arguments.count == 1, let command = arguments.first, commands.contains(command) else {
        throw TrackerError("Use tracker --help for available commands.")
    }

    _ = umask(0o077)
    let directory = environment["ZAKLADKA_TRACKER_DIR"].map { URL(fileURLWithPath: $0, isDirectory: true) }
        ?? FileManager.default.homeDirectoryForCurrentUser
            .appendingPathComponent("Library/Application Support/Zakladka", isDirectory: true)
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    let database = directory.appendingPathComponent("tracker.sqlite3")
    let store = try Store(path: database.path)

    switch command {
    case "pause", "resume":
        try store.setPaused(command == "pause")
    case "status":
        let state = try store.state()
        try printJSON(Status(paused: state.paused, accessibility: AXIsProcessTrusted(), database: database.path))
    case "snapshot":
        let state = try store.state()
        guard !state.paused else { throw TrackerError("Tracker is paused.") }
        let snapshot = try makeCapture(directory).snapshot()
        guard try store.state() == state else { throw TrackerError("Tracker pause status changed during capture.") }
        try printJSON(snapshot)
    case "run":
        let lock = open(directory.appendingPathComponent("tracker.lock").path, O_CREAT | O_RDWR, 0o600)
        guard lock >= 0 else { throw TrackerError("Could not open tracker lock.") }
        defer { close(lock) }
        guard flock(lock, LOCK_EX | LOCK_NB) == 0 else {
            throw TrackerError("Another tracker is already running for this state directory.")
        }
        let capture = try makeCapture(directory)
        var recorder = ActivityRecorder(store: store)
        try FileHandle.standardError.write(contentsOf: Data("tracker: sampling every five seconds\n".utf8))
        while true {
            let start = DispatchTime.now()
            let timestamp = nowMilliseconds()
            let state = try store.state()
            let item = state.paused ? nil : capture.activity()
            try recorder.record(item, at: timestamp, uptime: start.uptimeNanoseconds, state: state)
            Thread.sleep(until: Date(timeIntervalSinceNow: max(0, 5 - Double(DispatchTime.now().uptimeNanoseconds - start.uptimeNanoseconds) / 1e9)))
        }
    default:
        break
    }
}

private func makeCapture(_ directory: URL) throws -> Capture {
    let url = directory.appendingPathComponent("policy.json")
    let policy: Policy
    do {
        policy = try JSONDecoder().decode(Policy.self, from: Data(contentsOf: url))
    } catch let error as NSError where error.domain == NSCocoaErrorDomain && error.code == NSFileReadNoSuchFileError {
        policy = .defaults
    }
    return Capture(policy: policy)
}

do {
    try run()
} catch {
    let message = "tracker: \(error.localizedDescription)\n"
    try? FileHandle.standardError.write(contentsOf: Data(message.utf8))
    exit(1)
}
