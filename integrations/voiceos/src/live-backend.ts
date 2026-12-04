import { execFile, execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DryRunOpener, MacOpener, RestorePlanner } from "#restore";
import type { Checkpoint, DecisionBackend, RecentContext } from "./backend.js";

interface RuntimePaths {
  root: string;
  python: string;
  tracker: string;
}

export function pythonPath(): string {
  const path = process.env.ZAKLADKA_PYTHON ?? execFileSync("which", ["python3"], { encoding: "utf8" }).trim();
  if (!isAbsolute(path)) throw new Error("ZAKLADKA_PYTHON должен содержать абсолютный путь к Python 3.");
  return path;
}

function readRuntime(): RuntimePaths {
  try {
    return JSON.parse(readFileSync(new URL("./runtime.json", import.meta.url), "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    const root = fileURLToPath(new URL("../../../", import.meta.url));
    return { root, python: pythonPath(), tracker: join(root, "tracker/.build/tracker") };
  }
}

export class LiveBackend implements DecisionBackend {
  readonly mode = "live" as const;
  private readonly planner = new RestorePlanner({
    opener: process.env.DECISIONX_DRY_RUN === "1" ? new DryRunOpener() : new MacOpener(),
  });

  private call<T>(operation: string, payload: object): Promise<T> {
    const runtime = readRuntime();
    const python = process.env.ZAKLADKA_PYTHON ?? runtime.python;
    const tracker = process.env.ZAKLADKA_TRACKER_BIN ?? runtime.tracker;
    if (!isAbsolute(python) || !isAbsolute(tracker)) {
      throw new Error("Укажите абсолютные пути к Python и бинарнику трекера.");
    }
    const args = ["-m", "storage", "--tracker", tracker];
    if (process.env.ZAKLADKA_TRACKER_DIR) {
      args.push("--db", resolve(process.env.ZAKLADKA_TRACKER_DIR, "tracker.sqlite3"));
    }
    args.push(operation);

    return new Promise((resolve, reject) => {
      const child = execFile(python, args, {
        cwd: runtime.root, timeout: 25_000, maxBuffer: 8 * 1024 * 1024,
      }, (error, stdout, stderr) => {
        if (error) {
          let detail = stderr.trim();
          try { detail = JSON.parse(detail).error || detail; } catch { /* Python may emit plain text. */ }
          reject(new Error(error.killed
            ? "Хранилище не ответило за 25 секунд."
            : `Ошибка хранилища: ${detail || error.message}`));
          return;
        }
        try { resolve(JSON.parse(stdout) as T); }
        catch { reject(new Error("Хранилище вернуло некорректный JSON.")); }
      });
      // If Python exits before reading, the callback above reports the process error.
      child.stdin?.on("error", () => {});
      child.stdin?.end(JSON.stringify(payload));
    });
  }

  saveCheckpoint(note: string) {
    return this.call<Checkpoint>("save_checkpoint", { note });
  }

  getRecentContext(minutes: number) {
    return this.call<RecentContext>("get_recent_context", { minutes });
  }

  async getRestorePlan(checkpointId?: string) {
    const checkpoint = await this.call<Checkpoint | null>("get_checkpoint", { checkpoint_id: checkpointId });
    if (!checkpoint) throw new Error("Чекпоинт не найден. Сначала скажите «Запомни: …».");
    if (!checkpoint.resources.length) throw new Error("В этой закладке нет файлов или ссылок для восстановления.");
    // Refuse an oversized plan rather than silently opening a truncated list.
    const targets = [...new Set(checkpoint.resources.map(({ value }) => value))];
    if (targets.some(value => /[\r\n]/.test(value)) || targets.join("\n").length > 8000) {
      throw new Error("Список ресурсов не помещается в карточку восстановления. Сохраните закладку с меньшим набором ресурсов.");
    }
    return this.planner.createPlan(checkpoint);
  }

  restoreWorkspace(planId: string, targetsText: string) {
    if (process.platform !== "darwin" && process.env.DECISIONX_DRY_RUN !== "1") {
      throw new Error("Реальное открытие ресурсов поддерживается только на macOS.");
    }
    return this.planner.restore(planId, targetsText);
  }
}
