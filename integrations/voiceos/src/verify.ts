import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const directory = await mkdtemp(join(tmpdir(), "decisionx-verify-"));
const manifest = JSON.parse(await readFile(new URL("../voiceos.integration.json", import.meta.url), "utf8"));
const script = fileURLToPath(new URL("server.js", import.meta.url));
const env = { ...Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined)),
  DECISIONX_DATA_DIR: directory, DECISIONX_DRY_RUN: "1" };
let client: Client;
let transport: StdioClientTransport;

async function connect() {
  transport = new StdioClientTransport({ command: process.execPath, args: [script], env, stderr: "inherit" });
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
  assert.equal(data.mode, "demo");
  assert.ok(blocks[0].trailing.includes("Демо"));
  return data;
}

try {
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
  assert.equal(saved.checkpoint.source, "demo_fixture");
  assert.equal((await call("get_recent_context")).checkpoints[0].note, note);
  await client!.close();
  await connect();
  assert.equal((await call("get_recent_context")).checkpoints[0].id, saved.checkpoint.id);
  console.log("✓ Русская заметка сохраняется и переживает перезапуск MCP-сервера");

  const plan = await call("get_restore_plan");
  await call("restore_workspace", { plan_id: plan.plan_id, targets_text: "https://example.com/unapproved" }, true);
  const restored = await call("restore_workspace", { plan_id: plan.plan_id, targets_text: plan.resources[0].value });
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
} finally {
  await client!?.close();
  await rm(directory, { recursive: true, force: true });
}
