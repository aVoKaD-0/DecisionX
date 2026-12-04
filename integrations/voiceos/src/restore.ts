// Закладка · Windows 2 — план и восстановление рабочего места.
//
// Подключение в живом backend:
//   const restore = new RestoreService({ loadCheckpoint, opener: createSystemOpener() });
//   getRestorePlan(id)          → restore.getRestorePlan(id)
//   restoreWorkspace(plan, txt) → restore.restoreWorkspace(plan, txt)
// loadCheckpoint — чтение чекпоинта из SQLite (`python -m storage get_checkpoint`, Windows 1).
// Один экземпляр RestoreService на процесс MCP: планы живут в его памяти.
//
// Файл импортирует из backend.ts только типы, поэтому запускается и через
// tsc (dist/), и напрямую через type stripping Node 22.18+ (тесты в test/).

import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { stat } from "node:fs/promises";
import type { Checkpoint, Resource, RestorePlan, RestoreResult } from "./backend.js";

export type { Checkpoint, Resource, RestorePlan, RestoreResult };

// ---------- Формат `tracker snapshot` (Mac 2) ----------

export interface SnapshotItem {
  bundle_id?: string;
  app_name?: string;
  window_title?: string;
  project?: string;
  file_path?: string;
  url?: string;
}

export interface TrackerSnapshot {
  captured_at_ms?: number;
  items: SnapshotItem[];
  warnings?: string[];
}

// ---------- Проверки значений ----------

const ALLOWED_URL_PROTOCOLS = new Set(["http:", "https:"]);

export function isAllowedUrl(value: string): boolean {
  try {
    return ALLOWED_URL_PROTOCOLS.has(new URL(value).protocol);
  } catch {
    return false;
  }
}

/** Абсолютный путь macOS/Linux (`/…`) или Windows (`C:\…`, `C:/…`). */
export function isAbsoluteFilePath(value: string): boolean {
  return value.startsWith("/") || /^[A-Za-z]:[\\/]/.test(value);
}

export function fileName(path: string): string {
  const parts = path.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? path;
}

/** Ресурс можно показывать в карточке: URL http(s) или абсолютный путь, без переводов строк. */
export function isPlannableResource(resource: Resource): boolean {
  if (!resource.value || /[\r\n]/.test(resource.value) || resource.value.trim() !== resource.value) return false;
  return resource.kind === "url" ? isAllowedUrl(resource.value) : isAbsoluteFilePath(resource.value);
}

// ---------- Снимок → ресурсы ----------

/**
 * Превращает JSON `tracker snapshot` в открываемые ресурсы.
 * В живой схеме это делает Windows 1 при сохранении (storage.snapshot_resources);
 * функция нужна для проверок и ручного прогона на снимке трекера.
 */
export function snapshotToResources(snapshot: TrackerSnapshot): Resource[] {
  const out: Resource[] = [];
  const seen = new Set<string>();
  const push = (r: Resource) => {
    const key = `${r.kind}\u0000${r.value}`;
    if (seen.has(key) || !isPlannableResource(r)) return;
    seen.add(key);
    out.push(r);
  };
  for (const item of snapshot.items ?? []) {
    const filePath = item.file_path?.trim();
    if (filePath) push({ kind: "file", title: fileName(filePath), value: filePath });
    const url = item.url?.trim();
    if (url) push({ kind: "url", title: item.window_title?.trim() || url, value: url });
  }
  return out;
}

// ---------- Проверка перед открытием ----------

/** Расширения, которые `open` на macOS (или Windows) запустит, а не откроет. */
const EXECUTABLE_EXTENSIONS = new Set([
  ".app", ".command", ".sh", ".bash", ".zsh", ".tool", ".terminal",
  ".pkg", ".mpkg", ".dmg", ".scpt", ".applescript", ".workflow", ".action",
  ".jar", ".exe", ".bat", ".cmd", ".com", ".ps1", ".msi", ".vbs", ".lnk",
  ".webloc", ".inetloc", ".fileloc",
]);

export function extensionOf(path: string): string {
  const name = fileName(path);
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot).toLowerCase() : "";
}

/** Возвращает текст ошибки или null, если ресурс можно открывать. */
export type ResourceCheck = (resource: Resource) => Promise<string | null>;

export const defaultResourceCheck: ResourceCheck = async (resource) => {
  if (resource.kind === "url") {
    return isAllowedUrl(resource.value) ? null : "Разрешены только ссылки http и https";
  }
  const path = resource.value;
  if (!isAbsoluteFilePath(path)) return "Нужен полный путь к файлу";
  const ext = extensionOf(path);
  if (EXECUTABLE_EXTENSIONS.has(ext)) return "Исполняемые файлы не открываются";
  let info;
  try {
    info = await stat(path);
  } catch {
    return "Файл не найден";
  }
  if (!info.isFile()) return "Это не обычный файл";
  // Файл без расширения с битом исполнения macOS запустит в Terminal.
  if (ext === "" && process.platform !== "win32" && (info.mode & 0o111) !== 0) {
    return "Исполняемые файлы не открываются";
  }
  return null;
};

// ---------- Исполнители ----------

export interface Opener {
  /** true — ничего не запускается (тестовый режим). */
  readonly simulated: boolean;
  open(resource: Resource): Promise<void>;
}

function run(file: string, args: string[], timeoutMs: number): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile(file, args, { timeout: timeoutMs, windowsHide: true }, (error, _stdout, stderr) => {
      if (error) reject(new Error(String(stderr || "").trim() || error.message));
      else resolve();
    });
  });
}

export interface MacOpenerOptions {
  /** Приложение для URL, например "Google Chrome". По умолчанию — DECISIONX_BROWSER_APP или браузер системы. */
  browserApp?: string;
  /** Приложение для файлов, например "Visual Studio Code". По умолчанию — DECISIONX_FILE_APP или по типу файла. */
  fileApp?: string;
  timeoutMs?: number;
}

/** macOS: `/usr/bin/open [-a App] <путь|url>` через execFile, без shell. */
export class MacOpener implements Opener {
  readonly simulated = false;
  private readonly browserApp: string | undefined;
  private readonly fileApp: string | undefined;
  private readonly timeoutMs: number;

  constructor(options: MacOpenerOptions = {}) {
    // Без явных опций берём DECISIONX_BROWSER_APP / DECISIONX_FILE_APP из окружения MCP.
    this.browserApp = (options.browserApp ?? process.env.DECISIONX_BROWSER_APP) || undefined;
    this.fileApp = (options.fileApp ?? process.env.DECISIONX_FILE_APP) || undefined;
    this.timeoutMs = options.timeoutMs ?? 10_000;
  }

  open(resource: Resource): Promise<void> {
    const app = resource.kind === "url" ? this.browserApp : this.fileApp;
    return run("/usr/bin/open", app ? ["-a", app, resource.value] : [resource.value], this.timeoutMs);
  }
}

/** Windows: ручная проверка на машине разработчика. `explorer.exe <value>`, без cmd. */
export class WindowsOpener implements Opener {
  readonly simulated = false;
  async open(resource: Resource): Promise<void> {
    // explorer.exe возвращает код 1 даже при успешном открытии — не считаем это ошибкой.
    await run("explorer.exe", [resource.value], 10_000).catch((error: Error) => {
      if (!/Command failed/.test(error.message)) throw error;
    });
  }
}

/** Тестовый режим: ничего не запускает, запоминает вызовы. */
export class DryRunOpener implements Opener {
  readonly simulated = true;
  readonly calls: Resource[] = [];
  async open(resource: Resource): Promise<void> {
    this.calls.push(resource);
  }
}

/**
 * Исполнитель по окружению:
 * - DECISIONX_DRY_RUN=1 → DryRunOpener (как в демо-адаптере Mac 1);
 * - macOS → MacOpener (DECISIONX_BROWSER_APP, DECISIONX_FILE_APP);
 * - Windows → WindowsOpener; иначе — DryRunOpener.
 */
export function createSystemOpener(options: MacOpenerOptions = {}, env: NodeJS.ProcessEnv = process.env): Opener {
  if (env.DECISIONX_DRY_RUN === "1") return new DryRunOpener();
  if (process.platform === "darwin") {
    return new MacOpener({
      browserApp: options.browserApp ?? env.DECISIONX_BROWSER_APP,
      fileApp: options.fileApp ?? env.DECISIONX_FILE_APP,
      timeoutMs: options.timeoutMs,
    });
  }
  if (process.platform === "win32") return new WindowsOpener();
  return new DryRunOpener();
}

// ---------- План и восстановление ----------

export type RestoreErrorCode =
  | "checkpoint_not_found"
  | "no_resources"
  | "plan_not_found"
  | "plan_expired"
  | "plan_already_used"
  | "foreign_target"
  | "nothing_selected";

export class RestoreError extends Error {
  readonly code: RestoreErrorCode;
  constructor(code: RestoreErrorCode, message: string) {
    super(message);
    this.name = "RestoreError";
    this.code = code;
  }
}

/** План с числом ресурсов, не попавших в карточку из-за лимитов. Совместим с RestorePlan. */
export interface PlannedRestore extends RestorePlan {
  omitted_count: number;
}

interface StoredPlan {
  plan: RestorePlan;
  createdAt: number;
  used: boolean;
}

/** Лимит `targets_text` в схеме MCP-инструмента restore_workspace (server.ts). */
export const MCP_TARGETS_TEXT_LIMIT = 8000;
/** Сколько строк показывает карточка get_restore_plan (server.ts: `resources.slice(0, 5)`). */
export const CARD_RESOURCE_LIMIT = 5;

export interface RestorePlannerOptions {
  opener: Opener;
  check?: ResourceCheck;
  /** Сколько живёт план между показом карточки и подтверждением. */
  planTtlMs?: number;
  /** Максимум ресурсов в плане. Должен совпадать с числом строк карточки. */
  maxResources?: number;
  /** Максимум символов `targets_text`. */
  maxTargetsChars?: number;
  /** Сколько планов держать в памяти. */
  maxPlans?: number;
  now?: () => number;
  newId?: () => string;
}

/** Разбирает текст карточки: строки без пробелов по краям, без пустых и повторов. */
export function parseTargets(targetsText: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const line of targetsText.split(/\r?\n/)) {
    const value = line.trim();
    if (!value || seen.has(value)) continue;
    seen.add(value);
    out.push(value);
  }
  return out;
}

export class RestorePlanner {
  private readonly plans = new Map<string, StoredPlan>();
  private readonly opener: Opener;
  private readonly check: ResourceCheck;
  private readonly planTtlMs: number;
  private readonly maxResources: number;
  private readonly maxTargetsChars: number;
  private readonly maxPlans: number;
  private readonly now: () => number;
  private readonly newId: () => string;

  constructor(options: RestorePlannerOptions) {
    this.opener = options.opener;
    this.check = options.check ?? defaultResourceCheck;
    this.planTtlMs = options.planTtlMs ?? 10 * 60_000;
    this.maxResources = options.maxResources ?? CARD_RESOURCE_LIMIT;
    this.maxTargetsChars = options.maxTargetsChars ?? MCP_TARGETS_TEXT_LIMIT;
    this.maxPlans = options.maxPlans ?? 100;
    this.now = options.now ?? Date.now;
    this.newId = options.newId ?? randomUUID;
  }

  get simulated(): boolean {
    return this.opener.simulated;
  }

  /**
   * Строит неизменяемый план по сохранённым ресурсам чекпоинта. Ничего не открывает.
   * Некорректные ресурсы и повторы отбрасываются; если ресурсов больше лимита карточки
   * или `targets_text` не помещается в лимит MCP, в план и карточку попадает один и тот же
   * начальный поднабор. Чекпоинт без открываемых ресурсов → RestoreError("no_resources").
   */
  createPlan(checkpoint: Checkpoint): PlannedRestore {
    this.dropExpired();
    const candidates: Resource[] = [];
    const seen = new Set<string>();
    for (const r of checkpoint.resources ?? []) {
      if (!isPlannableResource(r) || seen.has(r.value)) continue;
      seen.add(r.value);
      candidates.push({ kind: r.kind, title: r.title || (r.kind === "file" ? fileName(r.value) : r.value), value: r.value });
    }
    if (candidates.length === 0) {
      throw new RestoreError(
        "no_resources",
        "В этой закладке нет файлов и вкладок, которые можно открыть. Заметка сохранена, но восстанавливать нечего.",
      );
    }

    const resources: Resource[] = [];
    let length = 0;
    for (const r of candidates) {
      if (resources.length >= this.maxResources) break;
      const added = (resources.length ? 1 : 0) + r.value.length;
      if (length + added > this.maxTargetsChars) continue;
      resources.push(r);
      length += added;
    }
    if (resources.length === 0) {
      throw new RestoreError("no_resources", "Ресурсы этой закладки слишком длинные для карточки восстановления.");
    }

    const plan: RestorePlan = {
      plan_id: this.newId(),
      checkpoint_id: checkpoint.id,
      targets_text: resources.map((r) => r.value).join("\n"),
      resources,
    };
    while (this.plans.size >= this.maxPlans) this.plans.delete(this.plans.keys().next().value!);
    this.plans.set(plan.plan_id, { plan: structuredClone(plan), createdAt: this.now(), used: false });
    return { ...plan, omitted_count: candidates.length - resources.length };
  }

  /**
   * Открывает подтверждённые строки плана.
   * - посторонняя строка → RestoreError("foreign_target"), ничего не открывается, план остаётся;
   * - план исполняется один раз, повтор → RestoreError("plan_already_used");
   * - ошибка одного ресурса попадает в failed, остальные открываются.
   */
  async restore(planId: string, targetsText: string): Promise<RestoreResult> {
    const stored = this.plans.get(planId);
    if (!stored) {
      throw new RestoreError("plan_not_found", "План восстановления не найден или устарел. Сначала вызовите get_restore_plan заново.");
    }
    if (stored.used) {
      throw new RestoreError("plan_already_used", "Этот план уже выполнен. Сначала вызовите get_restore_plan заново.");
    }
    if (this.now() - stored.createdAt > this.planTtlMs) {
      this.plans.delete(planId);
      throw new RestoreError("plan_expired", "План устарел. Сначала вызовите get_restore_plan заново.");
    }

    const byValue = new Map(stored.plan.resources.map((r) => [r.value, r] as const));
    const targets = parseTargets(targetsText);
    const foreign = targets.filter((t) => !byValue.has(t));
    if (foreign.length > 0) {
      throw new RestoreError("foreign_target", "В списке есть ресурс вне сохранённого плана. Получите план заново.");
    }
    if (targets.length === 0) {
      throw new RestoreError("nothing_selected", "Выберите хотя бы один ресурс из плана.");
    }

    // Помечаем до открытия, чтобы параллельный вызов не открыл всё второй раз.
    stored.used = true;

    const result: RestoreResult = { opened: [], failed: [], simulated: this.opener.simulated };
    for (const target of targets) {
      const resource = byValue.get(target)!;
      const problem = await this.check(resource);
      if (problem) {
        result.failed.push({ target, error: problem });
        continue;
      }
      try {
        await this.opener.open(resource);
        // В тестовом режиме ничего не открыто — не выдаём это за успех.
        if (!this.opener.simulated) result.opened.push(target);
      } catch (error) {
        result.failed.push({ target, error: error instanceof Error ? error.message : String(error) });
      }
    }
    return result;
  }

  private dropExpired(): void {
    const now = this.now();
    for (const [id, stored] of this.plans) {
      if (now - stored.createdAt > this.planTtlMs) this.plans.delete(id);
    }
  }
}

// ---------- Подключение к DecisionBackend ----------

/** Чтение чекпоинта: по ID или последний (без ID). null — нет такой записи. */
export type CheckpointLoader = (checkpointId?: string) => Promise<Checkpoint | null>;

export interface RestoreServiceOptions extends RestorePlannerOptions {
  loadCheckpoint: CheckpointLoader;
}

/**
 * Реализация `getRestorePlan` и `restoreWorkspace` из DecisionBackend.
 * Живой backend делегирует сюда; хранилище подаётся через loadCheckpoint.
 */
export class RestoreService {
  private readonly planner: RestorePlanner;
  private readonly loadCheckpoint: CheckpointLoader;

  constructor(options: RestoreServiceOptions) {
    this.planner = new RestorePlanner(options);
    this.loadCheckpoint = options.loadCheckpoint;
  }

  get simulated(): boolean {
    return this.planner.simulated;
  }

  async getRestorePlan(checkpointId?: string): Promise<PlannedRestore> {
    const checkpoint = await this.loadCheckpoint(checkpointId);
    if (!checkpoint) {
      throw new RestoreError(
        "checkpoint_not_found",
        checkpointId
          ? "Закладка с таким ID не найдена."
          : "Сохранённых закладок пока нет. Сначала скажите «Запомни: …».",
      );
    }
    return this.planner.createPlan(checkpoint);
  }

  restoreWorkspace(planId: string, targetsText: string): Promise<RestoreResult> {
    return this.planner.restore(planId, targetsText);
  }
}
