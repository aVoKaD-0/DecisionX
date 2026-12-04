import { cp, mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = new URL("../", import.meta.url);
const manifest = JSON.parse(await readFile(new URL("voiceos.integration.json", root), "utf8"));
const localDataRoot = process.platform === "darwin"
  ? join(homedir(), "Library", "Application Support")
  : process.platform === "win32"
    ? process.env.LOCALAPPDATA || join(homedir(), "AppData", "Local")
    : process.env.XDG_DATA_HOME || join(homedir(), ".local", "share");
const directory = join(localDataRoot, "DecisionX", "voiceos-mac1");
const serverPath = join(directory, "dist", "server.js");

await mkdir(directory, { recursive: true, mode: 0o700 });
// Copy only runtime code and dependencies. Dereference npm links so the staged
// runtime cannot resolve a symlink back into the Documents/iCloud source tree.
for (const name of ["dist", "node_modules"]) {
  await cp(fileURLToPath(new URL(`${name}/`, root)), join(directory, name), {
    recursive: true, dereference: true, force: true,
  });
}
manifest.runtime = { kind: "local-mcp", command: process.execPath, args: [serverPath] };
await writeFile(join(directory, "voiceos.integration.json"), JSON.stringify(manifest, null, 2) + "\n");
await writeFile(join(directory, "package.json"), JSON.stringify({
  name: "@decisionx/voiceos-local", version: manifest.version, private: true, type: "module",
}, null, 2) + "\n");
// An existing .local-data/ belongs to the user; preparing code never replaces it.
console.log("Локальная копия VoiceOS вне Documents/iCloud:\n" + directory);
console.log("\nДля Apps → Custom → Create вставьте команду:\nnode " + JSON.stringify(serverPath));
console.log("\nЭто прямое подключение MCP. Для нативного манифеста используйте папку приложения, созданного через Studio.");
