import assert from "node:assert/strict";
import { mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";
import { pythonPath } from "./live-backend.js";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const directory = await mkdtemp(join(tmpdir(), "decisionx-verify-"));
const manifest = JSON.parse(await readFile(new URL("../voiceos.integration.json", import.meta.url), "utf8"));
const script = process.env.DECISIONX_VERIFY_SERVER ?? fileURLToPath(new URL("server.js", import.meta.url));
let tracker = join(directory, "fixture-tracker.py");
let snapshotPath = join(directory, "snapshot.json");
const fixture = JSON.parse(await readFile(new URL("../../../storage/tests/fixtures/snapshot.json", import.meta.url), "utf8"));
const fixtureFile = join(directory, "test_token.py");
fixture.items[0].file_path = fixtureFile;
fixture.items[1].url = "https://github.com/aVoKaD-0/DecisionX";
fixture.items[1].window_title = "DecisionX на GitHub";
fixture.items[2].url = "https://docs.voiceos.com/integrations";
fixture.items[2].window_title = "Документация интеграций VoiceOS";
fixture.warnings = ["Тестовое предупреждение трекера"];
await writeFile(fixtureFile, "# Test fixture\n");
await writeFile(snapshotPath, JSON.stringify(fixture));
await writeFile(tracker, 'import sys\nfrom pathlib import Path\nassert sys.argv[1:] == ["snapshot"]\nsys.stdout.buffer.write(Path(__file__).with_name("snapshot.json").read_bytes())\n');
const python = pythonPath();
const db = join(directory, "tracker.sqlite3");
const env = { ...Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined)),
  DECISIONX_DATA_DIR: directory, DECISIONX_DRY_RUN: "1", DECISIONX_MODE: "live",
  ZAKLADKA_PYTHON: python, ZAKLADKA_TRACKER_DIR: directory, ZAKLADKA_TRACKER_BIN: tracker };
let command = process.execPath;
let args = [script];
let cwd = directory;
let client: Client;
let transport: StdioClientTransport;

async function connect() {
  transport = new StdioClientTransport({ command, args, cwd, env, stderr: "inherit" });
  client = new Client({ name: "decisionx-verify", version: "0.1.0" });
  await client.connect(transport);
}

async function call(name: string, args: Record<string, unknown> = {}, expectError = false) {
  const response = await client.callTool({ name, arguments: args });
  assert.equal(Boolean(response.isError), expectError, JSON.stringify(response));
  const text = (response.content as Array<{ type: string; text?: string }>).find((block) => block.type === "text")?.text;
  assert.ok(text, `${name}: no text result`);
  if (expectError) return text;
  const data = JSON.parse(text);
  const blocks = data._voiceos_glance.blocks;
  assert.ok(blocks.length >= 1 && blocks.length <= 3, `${name}: card block count`);
  assert.equal(data.mode, env.DECISIONX_MODE);
  return data;
}

try {
  if (process.argv.includes("--install")) {
    const initialDir = join(directory, "VoiceOS original");
    const movedDir = join(directory, "VoiceOS moved");
    execFileSync(process.execPath, [fileURLToPath(new URL("prepare-local.js", import.meta.url))], {
      env: { ...env, DECISIONX_INSTALL_DIR: initialDir }, stdio: "inherit",
    });
    await rename(initialDir, movedDir);
    const installed = JSON.parse(await readFile(join(movedDir, "voiceos.integration.json"), "utf8"));
    assert.deepEqual(installed.runtime.args, ["dist/server.js"]);
    assert.equal(installed.runtime.command, process.execPath);
    command = installed.runtime.command;
    args = installed.runtime.args;
    cwd = movedDir;
    tracker = join(movedDir, "bin", "tracker.py");
    snapshotPath = join(movedDir, "bin", "snapshot.json");
    await writeFile(snapshotPath, JSON.stringify(fixture));
    Reflect.deleteProperty(env, "ZAKLADKA_PYTHON");
    Reflect.deleteProperty(env, "ZAKLADKA_TRACKER_BIN");

    // Custom MCP launches with a full script path and an unrelated working directory.
    args = [join(movedDir, ...installed.runtime.args)];
    cwd = directory;
    await connect();
    assert.equal((await client!.listTools()).tools.length, 4);
    await client!.close();
    args = installed.runtime.args;
    cwd = movedDir;
  }
  await connect();
  const tools = (await client!.listTools()).tools;
  assert.deepEqual(tools.map((tool) => tool.name).sort(), manifest.tools.map((tool: { name: string }) => tool.name).sort());
  for (const tool of tools) {
    const declared = manifest.tools.find((item: { name: string }) => item.name === tool.name);
    assert.equal(tool.description, declared.description);
    assert.deepEqual(Object.keys(tool.inputSchema.properties ?? {}).sort(), Object.keys(declared.inputSchema.properties ?? {}).sort());
    assert.deepEqual([...(tool.inputSchema.required ?? [])].sort(), [...(declared.inputSchema.required ?? [])].sort());
    if (["save_checkpoint", "restore_workspace"].includes(tool.name)) {
      assert.ok(declared.confirmation, `${tool.name} must declare confirmation`);
      const actions = declared.confirmation.root.footer[0].items;
      assert.equal(actions.filter((action: { role: string }) => action.role === "confirm").length, 1);
      assert.equal(actions.filter((action: { role: string }) => action.role === "cancel").length, 1);
    } else assert.equal(declared.confirmation, undefined);
  }
  console.log("✓ Реальное MCP-соединение; имена, аргументы и подтверждения согласованы с манифестом");

  const empty = await call("get_recent_context");
  assert.deepEqual(empty.checkpoints, []);
  assert.equal(empty.tracking_enabled, false);
  await call("get_restore_plan", {}, true);
  await call("save_checkpoint", { note: "  " }, true);
  await call("get_recent_context", { minutes: -1 }, true);
  console.log("✓ Пустая история и неправильные аргументы не создают ложный результат");

  const note = "Тест падает из-за таймзоны — продолжить с UTC";
  const saved = await call("save_checkpoint", { note });
  assert.equal(saved.checkpoint.note, note);
  assert.equal(saved.checkpoint.source, "tracker");
  assert.deepEqual(saved.checkpoint.resources.filter((r: { kind: string }) => r.kind === "url")
    .map((r: { value: string }) => r.value), fixture.items.slice(1).map((item: { url: string }) => item.url));
  assert.deepEqual(saved.warnings, fixture.warnings);
  assert.equal((await call("get_recent_context")).checkpoints[0].note, note);
  await client!.close();
  await connect();
  assert.equal((await call("get_recent_context")).checkpoints[0].id, saved.checkpoint.id);
  console.log("✓ Русская заметка сохраняется и переживает перезапуск MCP-сервера");

  const plan = await call("get_restore_plan");
  await writeFile(snapshotPath, JSON.stringify({ ...fixture, items: [fixture.items[2]] }));
  const newer = await call("save_checkpoint", { note: "Другая задача" });
  assert.notEqual(newer.checkpoint.id, plan.checkpoint_id);
  assert.equal((await call("get_restore_plan", { checkpoint_id: saved.checkpoint.id })).targets_text, plan.targets_text);
  await call("restore_workspace", { plan_id: plan.plan_id, targets_text: "https://example.com/unapproved" }, true);
  const restored = await call("restore_workspace", { plan_id: plan.plan_id, targets_text: plan.targets_text });
  assert.equal(restored.simulated, true);
  assert.deepEqual(restored.opened, []);
  assert.deepEqual(restored.failed, []);
  await call("restore_workspace", { plan_id: plan.plan_id, targets_text: plan.targets_text }, true);
  console.log("✓ Изменённый список проверяется; сторонний URL и повторный запуск отклоняются");

  const stale = await call("get_restore_plan");
  await client!.close();
  await connect();
  await call("restore_workspace", { plan_id: stale.plan_id, targets_text: stale.targets_text }, true);
  console.log("✓ План после перезапуска требует нового чтения; проверки не открывали приложения");
  const trackerSql = await readFile(new URL("../../../storage/tests/fixtures/tracker.sql", import.meta.url), "utf8");
  execFileSync(python, ["-c", `
import sqlite3, sys, time
with sqlite3.connect(sys.argv[1]) as db:
    db.executescript(sys.stdin.read())
    now = int(time.time() * 1000)
    db.execute("INSERT INTO tracker_activity VALUES (1, ?, ?, 'test.vscode', 'VS Code', NULL, 'test', ?, NULL)",
               (now-5000, now, sys.argv[2]))
    db.execute("UPDATE checkpoints SET created_at='2000-01-01T00:00:00.000Z'")
`, db, fixtureFile], { input: trackerSql });
  const old = await call("get_recent_context", { minutes: 1 });
  assert.deepEqual(old.checkpoints, []);
  assert.ok(old.last_checkpoint);
  assert.equal(old.sessions[0].files[0], fixtureFile);
  assert.equal(old.tracking_status.process_running, null);
  await writeFile(snapshotPath, JSON.stringify({ ...fixture, items: [] }));
  const blank = await call("save_checkpoint", { note: "Пустой снимок" });
  assert.deepEqual(blank.checkpoint.resources, []);
  assert.match(blank.warnings[0], /Снимок пуст/);
  await call("get_restore_plan", {}, true);
  await writeFile(tracker, "import sys\nprint('fixture tracker failure', file=sys.stderr)\nsys.exit(1)\n");
  assert.match(await call("save_checkpoint", { note: "Не сохранять" }, true), /fixture tracker failure/);
  assert.equal((await call("get_recent_context")).last_checkpoint.id, blank.checkpoint.id);

  await client!.close();
  env.DECISIONX_MODE = "demo";
  await connect();
  const demo = await call("save_checkpoint", { note: "Тест деморежима" });
  assert.equal(demo.checkpoint.source, "demo_fixture");
  assert.deepEqual(demo.checkpoint.resources.map((resource: { value: string }) => resource.value),
    fixture.items.slice(1).map((item: { url: string }) => item.url));
  console.log("✓ SQLite, сессии, старый чекпоинт, пустой снимок, ошибки трекера и отдельный деморежим");
} finally {
  await client!?.close();
  await rm(directory, { recursive: true, force: true });
}
