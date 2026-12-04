// Закладка · Windows 2 — план и восстановление рабочего места.
//
// Модуль без внешних зависимостей. Встраивается в backend Mac 1
// (integrations/voiceos): getRestorePlan → RestorePlanner.createPlan,
// restoreWorkspace → RestorePlanner.restore.
//
// Типы Resource / Checkpoint / RestorePlan / RestoreResult повторяют
// контракт из TEAM_HANDOFF_MAC1.md. После появления backend.ts в репозитории
// их нужно импортировать оттуда, а локальные копии удалить.

import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { stat } from "node:fs/promises";

// ---------- Контракт Mac 1 ----------

export interface Resource {
  kind: "url" | "file";
  title: string;
  value: string; // URL или полный путь к файлу
}

export interface Checkpoint {
  id: string; // UUID
  created_at: string; // ISO 8601 UTC
  note: string;
  resources: Resource[];
  source: "demo_fixture" | "tracker";
}

export interface RestorePlan {
  plan_id: string; // UUID
  checkpoint_id: string;
  targets_text: string; // value каждого ресурса, один на строку
  resources: Resource[];
}

export interface RestoreResult {
  opened: string[];
  failed: Array<{ target: string; error: string }>;
  simulated: boolean;
}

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

// ---------- Снимок → ресурсы ----------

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

function resourceKey(r: Pick<Resource, "kind" | "value">): string {
  return `${r.kind}\u0000${r.value}`;
}

/**
 * Превращает JSON `tracker snapshot` в открываемые ресурсы.
 * - `file_path` → kind "file", подпись — имя файла;
 * - `url` → kind "url", подпись — `window_title`, иначе сам URL;
 * - элементы только с приложением/заголовком пропускаются;
 * - некорректные пути и URL с неразрешённой схемой пропускаются;
 * - дубликаты по паре (kind, value) убираются, порядок сохраняется.
 */
export function snapshotToResources(snapshot: TrackerSnapshot): Resource[] {
  const out: Resource[] = [];
  const seen = new Set<string>();
  const push = (r: Resource) => {
    const key = resourceKey(r);
    if (seen.has(key)) return;
    seen.add(key);
    out.push(r);
  };

  for (const item of snapshot.items ?? []) {
    const filePath = item.file_path?.trim();
    if (filePath && isAbsoluteFilePath(filePath)) {
      push({ kind: "file", title: fileName(filePath), value: filePath });
    }
    const url = item.url?.trim();
    if (url && isAllowedUrl(url)) {
      const title = item.window_title?.trim();
      push({ kind: "url", title: title || url, value: url });
    }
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
      if (error) {
        const detail = String(stderr || "").trim() || error.message;
        reject(new Error(detail));
      } else {
        resolve();
      }
    });
  });
}

export interface MacOpenerOptions {
  /** Например "Google Chrome". По умолчанию — браузер системы. */
  browserApp?: string;
  timeoutMs?: number;
}

/** macOS: `/usr/bin/open <path>` и `/usr/bin/open [-a App] <url>`, без shell. */
export class MacOpener implements Opener {
  readonly simulated = false;
  private readonly browserApp: string | undefined;
  private readonly timeoutMs: number;

  constructor(options: MacOpenerOptions = {}) {
    this.browserApp = options.browserApp;
    this.timeoutMs = options.timeoutMs ?? 10_000;
  }

  open(resource: Resource): Promise<void> {
    const args =
      resource.kind === "url" && this.browserApp
        ? ["-a", this.browserApp, resource.value]
        : [resource.value];
    return run("/usr/bin/open", args, this.timeoutMs);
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

export function createSystemOpener(options: MacOpenerOptions = {}): Opener {
  if (process.platform === "darwin") return new MacOpener(options);
  if (process.platform === "win32") return new WindowsOpener();
  return new DryRunOpener();
}

// ---------- План и восстановление ----------

export type RestoreErrorCode =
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

interface StoredPlan {
  plan: RestorePlan;
  createdAt: number;
  used: boolean;
}

export interface RestorePlannerOptions {
  opener: Opener;
  check?: ResourceCheck;
  /** Сколько живёт план между показом карточки и подтверждением. */
  planTtlMs?: number;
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
  private readonly now: () => number;
  private readonly newId: () => string;

  constructor(options: RestorePlannerOptions) {
    this.opener = options.opener;
    this.check = options.check ?? defaultResourceCheck;
    this.planTtlMs = options.planTtlMs ?? 10 * 60_000;
    this.now = options.now ?? Date.now;
    this.newId = options.newId ?? randomUUID;
  }

  /** Строит план по чекпоинту. Ничего не открывает. */
  createPlan(checkpoint: Checkpoint): RestorePlan {
    this.dropExpired();
    const resources: Resource[] = [];
    const seen = new Set<string>();
    for (const r of checkpoint.resources) {
      // Одинаковое value у файла и URL невозможно, поэтому строка карточки однозначна.
      if (seen.has(r.value)) continue;
      seen.add(r.value);
      resources.push({ kind: r.kind, title: r.title, value: r.value });
    }
    const plan: RestorePlan = {
      plan_id: this.newId(),
      checkpoint_id: checkpoint.id,
      targets_text: resources.map((r) => r.value).join("\n"),
      resources,
    };
    this.plans.set(plan.plan_id, { plan, createdAt: this.now(), used: false });
    return plan;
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
      throw new RestoreError("plan_not_found", "План восстановления не найден. Запросите новый план.");
    }
    if (stored.used) {
      throw new RestoreError("plan_already_used", "Этот план уже выполнен. Запросите новый план.");
    }
    if (this.now() - stored.createdAt > this.planTtlMs) {
      this.plans.delete(planId);
      throw new RestoreError("plan_expired", "План устарел. Запросите новый план.");
    }

    const byValue = new Map(stored.plan.resources.map((r) => [r.value, r] as const));
    const targets = parseTargets(targetsText);
    const foreign = targets.filter((t) => !byValue.has(t));
    if (foreign.length > 0) {
      throw new RestoreError(
        "foreign_target",
        `В списке есть ресурсы не из плана: ${foreign.join(", ")}`,
      );
    }
    if (targets.length === 0) {
      throw new RestoreError("nothing_selected", "Не выбрано ни одного ресурса.");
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
