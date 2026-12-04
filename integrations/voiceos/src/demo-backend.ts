import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import type { Checkpoint, DecisionBackend, RestorePlan, RestoreResult } from "./backend.js";

const execFileAsync = promisify(execFile);
const storedCheckpoint = z.object({
  id: z.string().uuid(),
  created_at: z.iso.datetime(),
  note: z.string().min(1).max(2000),
  resources: z.array(z.object({
    kind: z.enum(["url", "file"]), title: z.string(), value: z.string(),
  })),
  source: z.enum(["demo_fixture", "tracker"]),
});

export class DemoBackend implements DecisionBackend {
  readonly mode = "demo" as const;
  private readonly plans = new Map<string, RestorePlan>();
  private readonly dataDir = process.env.DECISIONX_DATA_DIR ||
    fileURLToPath(new URL("../.local-data/", import.meta.url));
  private readonly store = join(this.dataDir, "checkpoints.json");
  private writes = Promise.resolve();

  private async read(): Promise<Checkpoint[]> {
    try {
      return z.array(storedCheckpoint).parse(JSON.parse(await readFile(this.store, "utf8")));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw new Error("Не удалось прочитать демо-хранилище. Проверьте checkpoints.json.");
    }
  }

  async saveCheckpoint(note: string): Promise<Checkpoint> {
    const checkpoint: Checkpoint = {
      id: randomUUID(), created_at: new Date().toISOString(), note,
      source: "demo_fixture",
      resources: [
        { kind: "url", title: "DecisionX на GitHub", value: "https://github.com/aVoKaD-0/DecisionX" },
        { kind: "url", title: "Документация интеграций VoiceOS", value: "https://docs.voiceos.com/integrations" },
      ],
    };
    const write = this.writes.then(async () => {
      const entries = await this.read();
      await mkdir(this.dataDir, { recursive: true, mode: 0o700 });
      const temporary = `${this.store}.${randomUUID()}.tmp`;
      await writeFile(temporary, JSON.stringify([...entries, checkpoint], null, 2), { mode: 0o600 });
      await rename(temporary, this.store);
    });
    this.writes = write.catch(() => {});
    await write;
    return checkpoint;
  }

  async getRecentContext(minutes: number) {
    await this.writes;
    const cutoff = Date.now() - minutes * 60_000;
    const entries = await this.read();
    return {
      checkpoints: entries.filter((entry) => Date.parse(entry.created_at) >= cutoff).reverse().slice(0, 10),
      period_minutes: minutes,
      last_checkpoint: entries.at(-1) ?? null,
      sessions: [],
      tracking_enabled: false,
      tracking_status: { paused: null, process_running: null },
      warnings: [],
    };
  }

  async getRestorePlan(checkpointId?: string): Promise<RestorePlan> {
    await this.writes;
    const entries = await this.read();
    const checkpoint = checkpointId ? entries.find((entry) => entry.id === checkpointId) : entries.at(-1);
    if (!checkpoint) throw new Error("Чекпоинт не найден. Сначала скажите «Запомни: …».");
    // Demo resources are deliberately fixed, not observed activity or arbitrary saved file paths.
    const resources = checkpoint.resources.filter((resource) =>
      resource.kind === "url" && [
        "https://github.com/aVoKaD-0/DecisionX", "https://docs.voiceos.com/integrations",
      ].includes(resource.value));
    if (!resources.length) throw new Error("В чекпоинте нет доступных демо-ресурсов.");
    const plan: RestorePlan = {
      plan_id: randomUUID(), checkpoint_id: checkpoint.id,
      targets_text: resources.map((resource) => resource.value).join("\n"), resources,
    };
    if (this.plans.size >= 100) this.plans.delete(this.plans.keys().next().value!);
    this.plans.set(plan.plan_id, structuredClone(plan));
    return plan;
  }

  async restoreWorkspace(planId: string, targetsText: string): Promise<RestoreResult> {
    const plan = this.plans.get(planId);
    if (!plan) throw new Error("План устарел или уже выполнен. Сначала вызовите get_restore_plan заново.");
    const targets = [...new Set(targetsText.split(/\r?\n/).map((value) => value.trim()).filter(Boolean))];
    if (!targets.length) throw new Error("Выберите хотя бы один ресурс из плана.");
    const allowed = new Set(plan.resources.map((resource) => resource.value));
    if (targets.some((target) => !allowed.has(target))) {
      throw new Error("В списке есть ресурс вне сохранённого плана. Получите план заново.");
    }
    const simulated = process.env.DECISIONX_DRY_RUN === "1";
    if (!simulated && process.platform !== "darwin") {
      throw new Error("Открытие ресурсов в этом адаптере поддерживает только macOS.");
    }
    // Consume before executing so repeated calls cannot duplicate opening resources.
    this.plans.delete(planId);
    const result: RestoreResult = { opened: [], failed: [], simulated };
    for (const target of targets) {
      try {
        if (!simulated) await execFileAsync("/usr/bin/open", ["--", target], { timeout: 5000 });
        // In dry-run no resource was opened: do not report simulated actions as real success.
        if (!simulated) result.opened.push(target);
      } catch (error) {
        result.failed.push({ target, error: error instanceof Error ? error.message : String(error) });
      }
    }
    return result;
  }
}
