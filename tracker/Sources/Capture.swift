import AppKit
import ApplicationServices
import Foundation

struct Item: Codable, Equatable {
    let bundle_id: String
    let app_name: String
    var window_title: String? = nil
    var project: String? = nil
    var file_path: String? = nil
    var url: String? = nil
}

struct Snapshot: Encodable {
    let captured_at_ms: Int64
    let items: [Item]
    let warnings: [String]
}

struct Policy: Decodable {
    let allowed_browser_domains: [String]
    let blocked_browser_domains: [String]
    let blocked_bundle_ids: [String]

    static let defaults = Policy(
        allowed_browser_domains: ["developer.apple.com", "docs.voiceos.com", "code.visualstudio.com",
                                  "developer.mozilla.org", "docs.python.org", "swift.org"],
        blocked_browser_domains: [],
        blocked_bundle_ids: []
    )

    func blocks(_ bundle: String) -> Bool {
        let id = bundle.lowercased()
        return ["com.1password.", "com.agilebits.", "com.bitwarden.", "com.dashlane.",
                "com.lastpass.", "org.keepassxc."].contains(where: { id.hasPrefix($0) })
            || blocked_bundle_ids.contains(where: { id == $0.lowercased() })
    }

    func publicURL(_ raw: String) -> String? {
        guard raw.utf8.count <= 8_192, var parts = URLComponents(string: raw),
              let scheme = parts.scheme?.lowercased(), ["https", "http"].contains(scheme),
              let host = parts.host?.lowercased().trimmingCharacters(in: CharacterSet(charactersIn: ".")),
              parts.user == nil, parts.password == nil else { return nil }

        func matches(_ domain: String) -> Bool {
            let domain = domain.lowercased().trimmingCharacters(in: .whitespacesAndNewlines)
            return !domain.isEmpty && (host == domain || host.hasSuffix("." + domain))
        }

        let denied = ["sberbank.ru", "tbank.ru", "tinkoff.ru", "alfabank.ru", "vtb.ru",
                      "bankofamerica.com", "chase.com", "paypal.com"] + blocked_browser_domains
        guard !denied.contains(where: matches),
              allowed_browser_domains.contains(where: matches) else { return nil }
        parts.query = nil
        parts.fragment = nil
        return parts.string
    }
}

struct Capture {
    static let chrome = "com.google.Chrome"
    static let editors: Set<String> = ["com.microsoft.VSCode", "com.microsoft.VSCodeInsiders",
                                       "com.jetbrains.pycharm", "com.jetbrains.pycharm.ce"]
    static let appOnly: Set<String> = ["ru.keepcoder.Telegram", "org.telegram.desktop"]
    let policy: Policy

    func activity() -> Item? {
        guard let app = NSWorkspace.shared.frontmostApplication,
              let id = app.bundleIdentifier, !policy.blocks(id) else { return nil }
        let item: Item?
        switch id {
        case Self.chrome:
            item = chromeTabs(all: false).items.first
        case _ where Self.editors.contains(id):
            item = editorItems(app, all: false).first
        case _ where Self.appOnly.contains(id):
            item = baseItem(app)
        default:
            return nil
        }
        guard NSWorkspace.shared.frontmostApplication?.processIdentifier == app.processIdentifier else {
            return nil
        }
        return item
    }

    func snapshot() -> Snapshot {
        var items: [Item] = []
        var warnings: [String] = []
        let apps = NSWorkspace.shared.runningApplications

        if !AXIsProcessTrusted() {
            warnings.append("Accessibility is disabled. Editor titles and paths are unavailable.")
        }
        for app in apps {
            guard let id = app.bundleIdentifier, !policy.blocks(id) else { continue }
            if Self.editors.contains(id) {
                items += editorItems(app, all: true)
            } else if id == Self.chrome {
                let result = chromeTabs(all: true)
                items += result.items
                if let warning = result.warning { warnings.append(warning) }
            }
        }

        var unique: [Item] = []
        for item in items where !unique.contains(item) { unique.append(item) }
        return Snapshot(captured_at_ms: nowMilliseconds(), items: unique, warnings: warnings)
    }

    private func baseItem(_ app: NSRunningApplication) -> Item? {
        guard let id = app.bundleIdentifier else { return nil }
        return Item(bundle_id: id, app_name: app.localizedName ?? id)
    }

    private func editorItems(_ app: NSRunningApplication, all: Bool) -> [Item] {
        guard let base = baseItem(app) else { return [] }
        guard AXIsProcessTrusted() else { return [base] }

        let element = AXUIElementCreateApplication(app.processIdentifier)
        AXUIElementSetMessagingTimeout(element, 0.4)
        let focused: AXUIElement? = attribute(element, kAXFocusedWindowAttribute)
        let windows: [AXUIElement] = all
            ? (attribute(element, kAXWindowsAttribute) ?? [])
            : focused.map { [$0] } ?? []
        if windows.isEmpty { return [base] }

        return windows.prefix(12).map { window in
            var item = base
            let title: String? = attribute(window, kAXTitleAttribute)
            let document: String? = attribute(window, kAXDocumentAttribute)
            let titleFields = title?.components(separatedBy: " ⟐ ") ?? []
            item.window_title = title.map { String($0.prefix(512)) }
            item.project = titleFields.count == 3 && !titleFields[1].isEmpty ? titleFields[1] : nil
            item.file_path = existingFile(document)
                ?? (titleFields.count == 3 ? existingFile(titleFields[0]) : nil)
            return item
        }
    }

    private func attribute<T>(_ element: AXUIElement, _ name: String) -> T? {
        var value: CFTypeRef?
        guard AXUIElementCopyAttributeValue(element, name as CFString, &value) == .success else {
            return nil
        }
        return value as? T
    }

    private func existingFile(_ value: String?) -> String? {
        guard let value else { return nil }
        let path: String
        if let url = URL(string: value), url.isFileURL, (url.host ?? "").isEmpty {
            path = url.path
        } else {
            path = value
        }
        var isDirectory: ObjCBool = false
        guard path.hasPrefix("/"), FileManager.default.fileExists(atPath: path, isDirectory: &isDirectory),
              !isDirectory.boolValue else { return nil }
        return path
    }

    private struct BrowserResult: Decodable {
        struct Tab: Decodable {
            let url: String
            let title: String?
        }
        let tabs: [Tab]
    }

    private func chromeTabs(all: Bool) -> (items: [Item], warning: String?) {
        guard !NSRunningApplication.runningApplications(withBundleIdentifier: Self.chrome).isEmpty else {
            return ([], nil)
        }
        let process = Process()
        let pipe = Pipe()
        process.executableURL = URL(fileURLWithPath: "/usr/bin/osascript")
        process.arguments = ["-l", "JavaScript", "-e", Self.chromeScript, all ? "all" : "active"]
        process.standardOutput = pipe
        process.standardError = FileHandle.nullDevice
        let warning = "Chrome tabs unavailable. Check the Automation permission for the process launching tracker."
        do { try process.run() } catch { return ([], warning) }

        let timeout = DispatchWorkItem {
            if process.isRunning { process.terminate() }
        }
        DispatchQueue.global().asyncAfter(deadline: .now() + 3, execute: timeout)
        let output = pipe.fileHandleForReading.readDataToEndOfFile()
        process.waitUntilExit()
        timeout.cancel()
        guard process.terminationStatus == 0,
              let result = try? JSONDecoder().decode(BrowserResult.self, from: output) else {
            return ([], warning)
        }
        return (result.tabs.compactMap { tab in
            policy.publicURL(tab.url).map {
                Item(bundle_id: Self.chrome, app_name: "Google Chrome", window_title: tab.title, url: $0)
            }
        }, nil)
    }

    static let chromeScript = """
    function run(args) {
        const chrome = Application('com.google.Chrome');
        const windows = chrome.windows();
        const tabs = [];
        for (const window of (args[0] === 'all' ? windows.slice(0, 12) : windows.slice(0, 1))) {
            if (window.mode() !== 'normal') continue;
            const source = args[0] === 'all' ? window.tabs().slice(0, 48 - tabs.length) : [window.activeTab()];
            for (const tab of source) {
                const url = tab.url();
                if (typeof url === 'string' && url.length <= 8192) {
                    const title = tab.title();
                    tabs.push({url, title: typeof title === 'string' ? title.slice(0, 512) : null});
                }
            }
            if (tabs.length >= 48) break;
        }
        return JSON.stringify({tabs});
    }
    """
}

func nowMilliseconds() -> Int64 { Int64(Date().timeIntervalSince1970 * 1000) }
