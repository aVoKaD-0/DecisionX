import { readFile } from "node:fs/promises";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { DemoBackend } from "./demo-backend.js";
import { LiveBackend } from "./live-backend.js";
import type { DecisionBackend } from "./backend.js";

const manifest = JSON.parse(await readFile(new URL("../voiceos.integration.json", import.meta.url), "utf8"));
const mode = process.env.DECISIONX_MODE ?? "live";
if (mode !== "live" && mode !== "demo") throw new Error("DECISIONX_MODE должен быть live или demo.");
const backend: DecisionBackend = mode === "demo" ? new DemoBackend() : new LiveBackend();
const server = new McpServer({ name: "decisionx", version: "0.1.0" });
const clip = (value: string, length: number) => value.length > length ? value.slice(0, length - 1) + "…" : value;
const warningRows = (warnings: string[]) => warnings.slice(0, 3).map((warning, index) =>
  [`Предупреждение ${index + 1}`, clip(warning.trim(), 64)]).filter(row => row[1]);
const header = (title: string) => ({
  type: "header", icon: "pin", title,
  ...(backend.mode === "demo" ? { trailing: "Демо-данные" } : {}),
});
const result = (data: Record<string, unknown>, blocks: object[]) => ({
  content: [{ type: "text" as const, text: JSON.stringify({
    mode: backend.mode,
    ...(backend.mode === "demo" ? { notice: "Заметки настоящие; ресурсы заданы тестовым адаптером. Фоновый трекер не подключён." } : {}),
    ...data, _voiceos_glance: { blocks },
  }) }],
});

function register(name: string, inputSchema: z.ZodRawShape,
  handler: (args: any) => Promise<ReturnType<typeof result>>) {
  const tool = manifest.tools.find((item: { name: string }) => item.name === name);
  server.registerTool(name, { title: tool.title, description: tool.description, inputSchema,
    annotations: { readOnlyHint: !tool.confirmation, destructiveHint: false,
      openWorldHint: name === "restore_workspace" } }, async (args) => {
    try { return await handler(args); }
    catch (error) {
      return { isError: true, content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }] };
    }
  });
}

register("save_checkpoint", { note: z.string().trim().min(1).max(2000).describe("Заметка о точке остановки") }, async ({ note }) => {
  const checkpoint = await backend.saveCheckpoint(note);
  const warnings = [...(checkpoint.warnings ?? [])];
  if (!checkpoint.resources.length) warnings.unshift("Снимок пуст: заметка сохранена без файлов и вкладок.");
  return result({ checkpoint, warnings }, [header("Точка остановки сохранена"), { type: "keyValue", pairs: [
    ["Заметка", clip(checkpoint.note, 64)],
    ["Ресурсы", backend.mode === "demo" ? `${checkpoint.resources.length} тестовых URL` : String(checkpoint.resources.length)],
    ...warningRows(warnings),
  ] }]);
});

register("get_recent_context", { minutes: z.number().int().min(1).max(1440).default(60).describe("Период в минутах, по умолчанию 60") }, async ({ minutes }) => {
  const context = await backend.getRecentContext(minutes);
  const latest = context.last_checkpoint;
  const paused = context.tracking_status.paused;
  const warnings = [...new Set([...context.warnings, ...(latest?.warnings ?? [])])];
  return result({ ...context, warnings, minutes }, [header("На чём вы остановились"), { type: "keyValue", pairs: [
    ["Последняя заметка", latest ? clip(latest.note, 64) : "Заметок пока нет"],
    ["Пауза трекера", paused === null ? "Статус неизвестен" : paused ? "Включена" : "Выключена"],
    ...warningRows(warnings),
  ] }]);
});

register("get_restore_plan", { checkpoint_id: z.string().uuid().optional().describe("ID чекпоинта; без ID используется последний") }, async ({ checkpoint_id }) => {
  const plan = await backend.getRestorePlan(checkpoint_id);
  return result({ ...plan, next_step: "Покажи полный список targets_text перед подтверждением. Вызови restore_workspace с точными plan_id и targets_text и дождись подтверждения VoiceOS. Если список нельзя редактировать, предложи подтвердить весь показанный список." }, [
    header("План восстановления"), { type: "list", rows: plan.resources.slice(0, 5).map((resource) => ({
      title: clip(resource.title, 60), subtitle: clip(resource.value, 72), icon: resource.kind === "url" ? "globe" : "file",
    })).concat(plan.resources.length > 5 ? [{ title: "Список продолжен", subtitle: "Полный список показан перед подтверждением", icon: "list" }] : []) },
  ]);
});

register("restore_workspace", {
  plan_id: z.string().uuid().describe("Точный plan_id из get_restore_plan"),
  targets_text: z.string().trim().min(1).max(8000).describe("Ресурсы из targets_text плана, один URL или путь на строку. Редактировать список можно, если это поддерживает карточка VoiceOS."),
}, async ({ plan_id, targets_text }) => {
  const restored = await backend.restoreWorkspace(plan_id, targets_text);
  return result({ ...restored, status: restored.simulated ? "simulated" : restored.failed.length ? (restored.opened.length ? "partial_failure" : "failed") : "open_requested",
    message: restored.simulated ? "Проверка без открытия приложений."
      : restored.failed.length ? (restored.opened.length ? "Часть ресурсов отправлена на открытие, часть завершилась ошибкой. Проверьте список ошибок и экран." : "Ни один ресурс не удалось открыть. Проверьте список ошибок.")
      : "macOS приняла запросы открытия; видимый результат проверьте на экране." }, [
    header(restored.simulated ? "Проверка восстановления" : "Результат восстановления"),
    { type: "keyValue", pairs: [["Запросов открытия", String(restored.opened.length)], ["Ошибок", String(restored.failed.length)]] },
  ]);
});

await server.connect(new StdioServerTransport());
