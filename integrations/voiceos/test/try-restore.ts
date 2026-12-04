// Ручная проверка восстановления на снимке трекера (из integrations/voiceos):
//
//   node test/try-restore.ts                                 # фикстура, тестовый режим
//   node test/try-restore.ts snapshot.json                   # свой снимок, тестовый режим
//   ../../tracker/.build/tracker snapshot | node test/try-restore.ts -    # снимок из stdin
//   node test/try-restore.ts snapshot.json --open            # реально открыть (macOS: open)
//   ... --open --browser "Google Chrome"                     # URL — в указанном браузере
//   ... --only <строка>                                      # оставить в «карточке» только эти строки

import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { text } from "node:stream/consumers";

import {
  type Checkpoint,
  type TrackerSnapshot,
  createSystemOpener,
  DryRunOpener,
  RestorePlanner,
  snapshotToResources,
} from "../src/restore.ts";

const args = process.argv.slice(2);
const flag = (name: string) => args.includes(name);
const values = (name: string) => args.flatMap((a, i) => (a === name && args[i + 1] ? [args[i + 1]] : []));
const optionValues = new Set([...values("--browser"), ...values("--only")]);
const source = args.find((a) => !a.startsWith("--") && !optionValues.has(a));

const raw =
  source === "-"
    ? await text(process.stdin)
    : await readFile(source ?? new URL("./fixtures/tracker-snapshot.json", import.meta.url), "utf8");
const snapshot = JSON.parse(raw) as TrackerSnapshot;

const checkpoint: Checkpoint = {
  id: randomUUID(),
  created_at: new Date().toISOString(),
  note: "ручная проверка try-restore",
  resources: snapshotToResources(snapshot),
  source: "tracker",
};

const opener = flag("--open") ? createSystemOpener({ browserApp: values("--browser")[0] }) : new DryRunOpener();
const planner = new RestorePlanner({ opener });
const plan = planner.createPlan(checkpoint);
console.log("План для карточки:");
console.log(JSON.stringify(plan, null, 2));
if (snapshot.warnings?.length) console.log("Предупреждения трекера:", snapshot.warnings);

const only = values("--only");
const targets = only.length ? only.join("\n") : plan.targets_text;
if (!targets) {
  console.log("В снимке нет открываемых ресурсов.");
} else {
  const result = await planner.restore(plan.plan_id, targets);
  console.log("Результат:");
  console.log(JSON.stringify(result, null, 2));
  if (opener instanceof DryRunOpener) {
    console.log("Тестовый режим, открыли бы:", opener.calls.map((r) => r.value));
  }
}
