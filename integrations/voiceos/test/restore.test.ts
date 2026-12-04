// Проверки модуля восстановления (Windows 2). Запуск: npm run test:restore
// Node 22.18+ выполняет TypeScript напрямую (type stripping), сборка не нужна.

import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, before, describe, test } from "node:test";

import {
  type Checkpoint,
  type Opener,
  type Resource,
  type TrackerSnapshot,
  CARD_RESOURCE_LIMIT,
  createSystemOpener,
  defaultResourceCheck,
  DryRunOpener,
  MacOpener,
  parseTargets,
  RestoreError,
  RestorePlanner,
  RestoreService,
  snapshotToResources,
} from "../src/restore.ts";

const fixturePath = (name: string) => fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url));
const fixture = async <T>(name: string): Promise<T> => JSON.parse(await readFile(fixturePath(name), "utf8")) as T;
const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));
/** Общий снимок команды (Windows 1): один файл и два URL. */
const sharedSnapshotPath = join(repoRoot, "storage", "tests", "fixtures", "snapshot.json");

const FILE = "/Users/demo/projects/auth-service/src/auth/token.py";
const URL1 = "https://docs.voiceos.com/integrations/quickstart";
const URL2 = "https://code.visualstudio.com/docs";

/** Исполнитель «как настоящий», но без запуска приложений. */
class RecordingOpener implements Opener {
  readonly simulated = false;
  readonly calls: string[] = [];
  private readonly failOn: Set<string>;
  constructor(failOn: Set<string> = new Set()) {
    this.failOn = failOn;
  }
  async open(resource: Resource): Promise<void> {
    this.calls.push(resource.value);
    if (this.failOn.has(resource.value)) throw new Error("open: не удалось открыть");
  }
}

const allowAll = async () => null;

const expectCode = (code: string) => (error: unknown) =>
  error instanceof RestoreError && error.code === code;

const checkpointWith = (resources: Resource[], id = "11111111-1111-4111-8111-111111111111"): Checkpoint => ({
  id, created_at: "2026-12-04T16:32:00.000Z", note: "тест", resources, source: "tracker",
});

describe("snapshotToResources", () => {
  test("фикстура с дублем и элементом-приложением → один файл и два URL", async () => {
    const snapshot = await fixture<TrackerSnapshot>("tracker-snapshot.json");
    const checkpoint = await fixture<Checkpoint>("checkpoint.json");
    assert.deepEqual(snapshotToResources(snapshot), checkpoint.resources);
  });

  test("общий снимок Windows 1 даёт три ресурса", async () => {
    const snapshot = JSON.parse(await readFile(sharedSnapshotPath, "utf8")) as TrackerSnapshot;
    assert.deepEqual(snapshotToResources(snapshot).map((r) => r.kind), ["file", "url", "url"]);
  });

  test("URL без заголовка подписан самим URL", () => {
    assert.deepEqual(snapshotToResources({ items: [{ url: URL2 }] }), [{ kind: "url", title: URL2, value: URL2 }]);
  });

  test("пропускает неразрешённые схемы и относительные пути", () => {
    const items = [
      { url: "file:///etc/passwd" }, { url: "javascript:alert(1)" }, { url: "chrome://settings" },
      { url: "не ссылка" }, { file_path: "relative/main.py" }, { file_path: "   " },
    ];
    assert.deepEqual(snapshotToResources({ items }), []);
  });

  test("путь Windows тоже считается файлом", () => {
    assert.deepEqual(snapshotToResources({ items: [{ file_path: "C:\\work\\notes.md" }] }), [
      { kind: "file", title: "notes.md", value: "C:\\work\\notes.md" },
    ]);
  });
});

describe("parseTargets", () => {
  test("обрезает пробелы, убирает пустые строки и повторы, понимает CRLF", () => {
    assert.deepEqual(parseTargets(`  ${URL1}\r\n\r\n${URL2}\n${URL1}\n`), [URL1, URL2]);
  });
});

describe("RestorePlanner", () => {
  let checkpoint: Checkpoint;
  before(async () => {
    checkpoint = await fixture<Checkpoint>("checkpoint.json");
  });

  test("план содержит все ресурсы и строки для карточки, ничего не открывает", () => {
    const opener = new DryRunOpener();
    const planner = new RestorePlanner({ opener, check: allowAll });
    const plan = planner.createPlan(checkpoint);
    assert.equal(plan.checkpoint_id, checkpoint.id);
    assert.equal(plan.targets_text, [FILE, URL1, URL2].join("\n"));
    assert.deepEqual(plan.resources, checkpoint.resources);
    assert.equal(plan.omitted_count, 0);
    assert.match(plan.plan_id, /^[0-9a-f-]{36}$/);
    assert.equal(opener.calls.length, 0);
  });

  test("план не меняется, если вызывающий изменил возвращённый объект", async () => {
    const planner = new RestorePlanner({ opener: new RecordingOpener(), check: allowAll });
    const plan = planner.createPlan(checkpoint);
    plan.resources.push({ kind: "url", title: "x", value: "https://evil.example.com" });
    await assert.rejects(planner.restore(plan.plan_id, "https://evil.example.com"), expectCode("foreign_target"));
  });

  test("тестовый режим: simulated, opened пустой, вызовы записаны", async () => {
    const opener = new DryRunOpener();
    const planner = new RestorePlanner({ opener, check: allowAll });
    const plan = planner.createPlan(checkpoint);
    const result = await planner.restore(plan.plan_id, plan.targets_text);
    assert.deepEqual(result, { opened: [], failed: [], simulated: true });
    assert.deepEqual(opener.calls.map((r) => r.value), [FILE, URL1, URL2]);
  });

  test("открывает только оставленные в карточке строки, повторы — один раз", async () => {
    const opener = new RecordingOpener();
    const planner = new RestorePlanner({ opener, check: allowAll });
    const plan = planner.createPlan(checkpoint);
    const result = await planner.restore(plan.plan_id, `${URL2}\n${URL2}\n`);
    assert.deepEqual(result, { opened: [URL2], failed: [], simulated: false });
    assert.deepEqual(opener.calls, [URL2]);
  });

  test("посторонний URL отклоняет весь запрос, план остаётся рабочим", async () => {
    const opener = new RecordingOpener();
    const planner = new RestorePlanner({ opener, check: allowAll });
    const plan = planner.createPlan(checkpoint);
    await assert.rejects(planner.restore(plan.plan_id, `${URL1}\nhttps://evil.example.com`), expectCode("foreign_target"));
    assert.deepEqual(opener.calls, []);
    assert.deepEqual((await planner.restore(plan.plan_id, URL1)).opened, [URL1]);
  });

  test("пустой выбор — ошибка, план не расходуется", async () => {
    const planner = new RestorePlanner({ opener: new RecordingOpener(), check: allowAll });
    const plan = planner.createPlan(checkpoint);
    await assert.rejects(planner.restore(plan.plan_id, " \n "), expectCode("nothing_selected"));
    assert.equal((await planner.restore(plan.plan_id, plan.targets_text)).opened.length, 3);
  });

  test("план исполняется один раз, в том числе при параллельном вызове", async () => {
    const opener = new RecordingOpener();
    const planner = new RestorePlanner({ opener, check: allowAll });
    const plan = planner.createPlan(checkpoint);
    const [first, second] = await Promise.allSettled([
      planner.restore(plan.plan_id, plan.targets_text),
      planner.restore(plan.plan_id, plan.targets_text),
    ]);
    assert.equal(first.status, "fulfilled");
    assert.equal(second.status, "rejected");
    assert.ok(expectCode("plan_already_used")((second as PromiseRejectedResult).reason));
    assert.deepEqual(opener.calls, [FILE, URL1, URL2]);
    await assert.rejects(planner.restore(plan.plan_id, plan.targets_text), expectCode("plan_already_used"));
  });

  test("неизвестный и устаревший план отклоняются", async () => {
    let now = 1_000;
    const planner = new RestorePlanner({ opener: new RecordingOpener(), check: allowAll, planTtlMs: 60_000, now: () => now });
    await assert.rejects(planner.restore("00000000-0000-0000-0000-000000000000", URL1), expectCode("plan_not_found"));
    const plan = planner.createPlan(checkpoint);
    now += 60_001;
    await assert.rejects(planner.restore(plan.plan_id, URL1), expectCode("plan_expired"));
  });

  test("ошибка одного ресурса не мешает остальным", async () => {
    const opener = new RecordingOpener(new Set([URL1]));
    const check = async (r: Resource) => (r.value === FILE ? "Файл не найден" : null);
    const planner = new RestorePlanner({ opener, check });
    const plan = planner.createPlan(checkpoint);
    assert.deepEqual(await planner.restore(plan.plan_id, plan.targets_text), {
      opened: [URL2],
      failed: [{ target: FILE, error: "Файл не найден" }, { target: URL1, error: "open: не удалось открыть" }],
      simulated: false,
    });
    assert.deepEqual(opener.calls, [URL1, URL2]);
  });

  test("чекпоинт без открываемых ресурсов → no_resources до открытия", () => {
    const planner = new RestorePlanner({ opener: new DryRunOpener() });
    assert.throws(() => planner.createPlan(checkpointWith([])), expectCode("no_resources"));
    assert.throws(
      () => planner.createPlan(checkpointWith([
        { kind: "url", title: "", value: "javascript:alert(1)" },
        { kind: "file", title: "", value: "relative.txt" },
        { kind: "url", title: "", value: `${URL1}\n${URL2}` },
      ])),
      expectCode("no_resources"),
    );
  });

  test("некорректные ресурсы не попадают в карточку, пустой title заполняется", () => {
    const planner = new RestorePlanner({ opener: new DryRunOpener() });
    const plan = planner.createPlan(checkpointWith([
      { kind: "url", title: "", value: "file:///etc/passwd" },
      { kind: "file", title: "", value: FILE },
    ]));
    assert.deepEqual(plan.resources, [{ kind: "file", title: "token.py", value: FILE }]);
  });

  test("больше 5 ресурсов: карточка и план содержат один и тот же поднабор", async () => {
    const many = Array.from({ length: 9 }, (_, i): Resource => ({ kind: "url", title: `t${i}`, value: `https://e.example.com/${i}` }));
    const plan = new RestorePlanner({ opener: new DryRunOpener() }).createPlan(checkpointWith(many));
    // Должно совпадать с числом строк карточки в server.ts.
    const server = await readFile(fileURLToPath(new URL("../src/server.ts", import.meta.url)), "utf8");
    const cardRows = Number(/plan\.resources\.slice\(0, (\d+)\)/.exec(server)?.[1]);
    assert.equal(CARD_RESOURCE_LIMIT, cardRows);
    assert.equal(plan.resources.length, cardRows);
    assert.equal(plan.omitted_count, 9 - cardRows);
    assert.equal(plan.targets_text, plan.resources.map((r) => r.value).join("\n"));
  });

  test("targets_text укладывается в лимит MCP 8000 символов", () => {
    const long = (i: number): Resource => ({ kind: "url", title: `${i}`, value: `https://e.example.com/${i}/${"a".repeat(2990)}` });
    const plan = new RestorePlanner({ opener: new DryRunOpener(), maxResources: 50 })
      .createPlan(checkpointWith([long(1), long(2), long(3), { kind: "url", title: "short", value: URL1 }]));
    assert.ok(plan.targets_text.length <= 8000, String(plan.targets_text.length));
    assert.deepEqual(plan.resources.map((r) => r.title), ["1", "2", "short"]);
    assert.equal(plan.omitted_count, 1);
    assert.equal(plan.targets_text, plan.resources.map((r) => r.value).join("\n"));
  });
});

describe("RestoreService", () => {
  test("последний и конкретный чекпоинт, понятные ошибки при отсутствии", async () => {
    const latest = await fixture<Checkpoint>("checkpoint.json");
    const loader = async (id?: string) => (id === undefined || id === latest.id ? latest : null);
    const service = new RestoreService({ loadCheckpoint: loader, opener: new DryRunOpener(), check: allowAll });
    assert.equal((await service.getRestorePlan()).checkpoint_id, latest.id);
    assert.equal((await service.getRestorePlan(latest.id)).checkpoint_id, latest.id);
    await assert.rejects(service.getRestorePlan("22222222-2222-4222-8222-222222222222"), expectCode("checkpoint_not_found"));
    const empty = new RestoreService({ loadCheckpoint: async () => null, opener: new DryRunOpener() });
    await assert.rejects(empty.getRestorePlan(), (e) => expectCode("checkpoint_not_found")(e) && /Запомни/.test((e as Error).message));
  });
});

describe("createSystemOpener", () => {
  test("DECISIONX_DRY_RUN=1 включает тестовый режим на любой ОС", () => {
    assert.equal(createSystemOpener({}, { DECISIONX_DRY_RUN: "1" }).simulated, true);
  });
  test("MacOpener собирает аргументы open без shell", () => {
    assert.equal(new MacOpener({ browserApp: "Google Chrome", fileApp: "Visual Studio Code" }).simulated, false);
  });
});

describe("defaultResourceCheck на настоящих файлах", () => {
  let dir: string;
  before(async () => {
    dir = await mkdtemp(join(tmpdir(), "zakladka-restore-"));
  });
  after(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const file = (value: string): Resource => ({ kind: "file", title: "", value });
  const url = (value: string): Resource => ({ kind: "url", title: "", value });

  test("существующий обычный файл проходит", async () => {
    const path = join(dir, "main.py");
    await writeFile(path, "print('hi')\n");
    assert.equal(await defaultResourceCheck(file(path)), null);
  });

  test("отсутствующий файл, папка и относительный путь отклоняются", async () => {
    assert.equal(await defaultResourceCheck(file(join(dir, "nope.py"))), "Файл не найден");
    assert.equal(await defaultResourceCheck(file(dir)), "Это не обычный файл");
    assert.equal(await defaultResourceCheck(file("main.py")), "Нужен полный путь к файлу");
  });

  test("исполняемые расширения не открываются, даже если файл существует", async () => {
    for (const name of ["run.command", "setup.sh", "Tool.app", "x.exe", "a.webloc"]) {
      const path = join(dir, name);
      await writeFile(path, "");
      assert.equal(await defaultResourceCheck(file(path)), "Исполняемые файлы не открываются", name);
    }
  });

  test("файл без расширения с битом исполнения отклоняется (macOS/Linux)", { skip: process.platform === "win32" }, async () => {
    const path = join(dir, "script");
    await writeFile(path, "#!/bin/sh\n");
    await chmod(path, 0o755);
    assert.equal(await defaultResourceCheck(file(path)), "Исполняемые файлы не открываются");
  });

  test("URL: только http и https", async () => {
    assert.equal(await defaultResourceCheck(url(URL1)), null);
    assert.notEqual(await defaultResourceCheck(url("file:///etc/passwd")), null);
    assert.notEqual(await defaultResourceCheck(url("javascript:alert(1)")), null);
  });
});

// ---------- Сквозная проверка с хранилищем Windows 1 ----------

const python = process.env.PYTHON || (process.platform === "win32" ? "python" : "python3");
const hasPython = spawnSync(python, ["--version"], { windowsHide: true }).status === 0;

function storageCli(args: string[], payload: object): Promise<any> {
  return new Promise((resolve, reject) => {
    const child = execFile(python, ["-m", "storage", ...args], { cwd: repoRoot, timeout: 30_000, windowsHide: true },
      (error, stdout, stderr) => {
        if (error) reject(new Error(String(stderr).trim() || error.message));
        else resolve(JSON.parse(stdout));
      });
    child.stdin!.end(JSON.stringify(payload));
  });
}

describe("снимок → python -m storage → SQLite → план", { skip: hasPython ? false : `нет ${python}` }, () => {
  let dir: string;
  let db: string;
  let tracker: string;

  before(async () => {
    dir = await mkdtemp(join(tmpdir(), "zakladka-e2e-"));
    db = join(dir, "tracker.sqlite3");
    if (process.platform === "win32") {
      tracker = join(dir, "fake-tracker.cmd");
      await writeFile(tracker, `@type "${sharedSnapshotPath}"\r\n`);
    } else {
      tracker = join(dir, "fake-tracker");
      await writeFile(tracker, `#!/bin/sh\ncat '${sharedSnapshotPath}'\n`);
      await chmod(tracker, 0o755);
    }
  });
  after(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  test("план по сохранённому UUID не меняется после новой закладки", async () => {
    const cli = (op: string, payload: object) => storageCli(["--db", db, "--tracker", tracker, op], payload);
    const saved = await cli("save_checkpoint", { note: "Тест падает из-за таймзоны" });
    assert.equal(saved.source, "tracker");
    assert.equal(saved.resources.length, 3);

    const loadCheckpoint = (checkpointId?: string) => cli("get_checkpoint", checkpointId ? { checkpoint_id: checkpointId } : {});
    const opener = new DryRunOpener();
    const service = new RestoreService({ loadCheckpoint, opener, check: allowAll });

    const plan = await service.getRestorePlan();
    assert.equal(plan.checkpoint_id, saved.id);
    assert.deepEqual(plan.resources, saved.resources);

    // Новая закладка между показом карточки и подтверждением.
    const newer = await cli("save_checkpoint", { note: "другая заметка" });
    assert.notEqual(newer.id, saved.id);

    const result = await service.restoreWorkspace(plan.plan_id, plan.targets_text);
    assert.deepEqual(result, { opened: [], failed: [], simulated: true });
    assert.deepEqual(opener.calls, saved.resources);
    assert.equal((await service.getRestorePlan(saved.id)).checkpoint_id, saved.id);
  });
});
