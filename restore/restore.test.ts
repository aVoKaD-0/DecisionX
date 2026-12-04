import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";

import {
  type Checkpoint,
  type Opener,
  type Resource,
  type TrackerSnapshot,
  defaultResourceCheck,
  DryRunOpener,
  parseTargets,
  RestoreError,
  RestorePlanner,
  snapshotToResources,
} from "./restore.ts";

const fixture = async <T>(name: string): Promise<T> =>
  JSON.parse(await readFile(new URL(`./fixtures/${name}`, import.meta.url), "utf8")) as T;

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

describe("snapshotToResources", () => {
  test("общая фикстура: один файл и два URL, без дублей и элементов-приложений", async () => {
    const snapshot = await fixture<TrackerSnapshot>("tracker-snapshot.json");
    const checkpoint = await fixture<Checkpoint>("checkpoint.json");
    assert.deepEqual(snapshotToResources(snapshot), checkpoint.resources);
  });

  test("URL без заголовка подписан самим URL", () => {
    assert.deepEqual(snapshotToResources({ items: [{ url: URL2 }] }), [
      { kind: "url", title: URL2, value: URL2 },
    ]);
  });

  test("пропускает неразрешённые схемы и относительные пути", () => {
    const items = [
      { url: "file:///etc/passwd" },
      { url: "javascript:alert(1)" },
      { url: "chrome://settings" },
      { url: "не ссылка" },
      { file_path: "relative/main.py" },
      { file_path: "   " },
    ];
    assert.deepEqual(snapshotToResources({ items }), []);
  });

  test("пустой снимок допустим", () => {
    assert.deepEqual(snapshotToResources({ items: [], warnings: ["нет Accessibility"] }), []);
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
    assert.match(plan.plan_id, /^[0-9a-f-]{36}$/);
    assert.equal(opener.calls.length, 0);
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
    await assert.rejects(
      planner.restore(plan.plan_id, `${URL1}\nhttps://evil.example.com`),
      expectCode("foreign_target"),
    );
    assert.deepEqual(opener.calls, []);
    const result = await planner.restore(plan.plan_id, URL1);
    assert.deepEqual(result.opened, [URL1]);
  });

  test("пустой выбор — ошибка, план не расходуется", async () => {
    const planner = new RestorePlanner({ opener: new RecordingOpener(), check: allowAll });
    const plan = planner.createPlan(checkpoint);
    await assert.rejects(planner.restore(plan.plan_id, " \n "), expectCode("nothing_selected"));
    const result = await planner.restore(plan.plan_id, plan.targets_text);
    assert.equal(result.opened.length, 3);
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
    await assert.rejects(
      planner.restore(plan.plan_id, plan.targets_text),
      expectCode("plan_already_used"),
    );
  });

  test("неизвестный и устаревший план отклоняются", async () => {
    let now = 1_000;
    const planner = new RestorePlanner({
      opener: new RecordingOpener(),
      check: allowAll,
      planTtlMs: 60_000,
      now: () => now,
    });
    await assert.rejects(
      planner.restore("00000000-0000-0000-0000-000000000000", URL1),
      expectCode("plan_not_found"),
    );
    const plan = planner.createPlan(checkpoint);
    now += 60_001;
    await assert.rejects(planner.restore(plan.plan_id, URL1), expectCode("plan_expired"));
  });

  test("ошибка одного ресурса не мешает остальным", async () => {
    const opener = new RecordingOpener(new Set([URL1]));
    const check = async (r: Resource) => (r.value === FILE ? "Файл не найден" : null);
    const planner = new RestorePlanner({ opener, check });
    const plan = planner.createPlan(checkpoint);
    const result = await planner.restore(plan.plan_id, plan.targets_text);
    assert.deepEqual(result, {
      opened: [URL2],
      failed: [
        { target: FILE, error: "Файл не найден" },
        { target: URL1, error: "open: не удалось открыть" },
      ],
      simulated: false,
    });
    assert.deepEqual(opener.calls, [URL1, URL2]);
  });

  test("пустой чекпоинт даёт пустой план", () => {
    const planner = new RestorePlanner({ opener: new DryRunOpener() });
    const plan = planner.createPlan({ ...checkpoint, resources: [] });
    assert.equal(plan.targets_text, "");
    assert.deepEqual(plan.resources, []);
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
