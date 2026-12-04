import { access, cp, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { homedir } from "node:os";
import { isAbsolute, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { pythonPath } from "./live-backend.js";

const root = new URL("../", import.meta.url);
const manifest = JSON.parse(await readFile(new URL("voiceos.integration.json", root), "utf8"));
const localDataRoot = process.platform === "darwin"
  ? join(homedir(), "Library", "Application Support")
  : process.platform === "win32"
    ? process.env.LOCALAPPDATA || join(homedir(), "AppData", "Local")
    : process.env.XDG_DATA_HOME || join(homedir(), ".local", "share");
const directory = process.env.DECISIONX_INSTALL_DIR ?? join(localDataRoot, "DecisionX", "voiceos-mac1");
if (!isAbsolute(directory)) throw new Error("DECISIONX_INSTALL_DIR должен быть абсолютным.");
const repository = fileURLToPath(new URL("../../", root));
const python = pythonPath();
await access(python);
const defaultTracker = join(repository, "tracker/.build/tracker");
if (process.platform === "darwin" && !process.env.ZAKLADKA_TRACKER_BIN) {
  execFileSync("/bin/sh", [join(repository, "tracker/build.sh")], { stdio: "inherit" });
}
const trackerSource = process.env.ZAKLADKA_TRACKER_BIN ?? defaultTracker;
if (!isAbsolute(trackerSource)) throw new Error("Укажите абсолютный путь в ZAKLADKA_TRACKER_BIN.");
await access(trackerSource);
const serverPath = join(directory, "dist", "server.js");

await mkdir(directory, { recursive: true, mode: 0o700 });
// Copy only runtime code and dependencies. Dereference npm links so the staged
// runtime cannot resolve a symlink back into the Documents/iCloud source tree.
const dist = new URL("dist/", root);
const installedDist = join(directory, "dist");
await mkdir(installedDist, { recursive: true });
for (const entry of await readdir(dist, { withFileTypes: true })) {
  if (entry.isFile() && entry.name.endsWith(".js")) {
    await cp(new URL(entry.name, dist), join(installedDist, entry.name));
  }
}
await cp(new URL("node_modules/", root), join(directory, "node_modules"), {
  recursive: true, dereference: true,
});
const tracker = join(directory, "bin", trackerSource.endsWith(".py") ? "tracker.py" : "tracker");
await mkdir(join(directory, "bin"), { recursive: true });
await cp(trackerSource, tracker);
await mkdir(join(directory, "storage"), { recursive: true });
for (const name of ["__init__.py", "__main__.py", "store.py"]) {
  await cp(join(repository, "storage", name), join(directory, "storage", name));
}
await writeFile(join(directory, "dist", "runtime.json"),
  JSON.stringify({ python, tracker: relative(directory, tracker) }) + "\n");
manifest.runtime = { kind: "local-mcp", command: process.execPath, args: manifest.runtime.args };
await writeFile(join(directory, "voiceos.integration.json"), JSON.stringify(manifest, null, 2) + "\n");
await writeFile(join(directory, "package.json"), JSON.stringify({
  name: "@decisionx/voiceos-local", version: manifest.version, private: true, type: "module",
}, null, 2) + "\n");
// An existing .local-data/ belongs to the user; preparing code never replaces it.
console.log("Локальная копия VoiceOS вне Documents/iCloud:\n" + directory);
console.log("\nДля Apps → Custom → Create вставьте команду:\nnode " + JSON.stringify(serverPath));
console.log("\nЭто прямое подключение MCP. Для нативного манифеста используйте папку приложения, созданного через Studio.");
