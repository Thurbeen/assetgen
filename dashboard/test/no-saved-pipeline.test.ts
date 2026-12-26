import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { savedPipelineFile, SEVEN_STAGES } from "../../core/test/saved-pipeline.ts";
import { answer, lines, type Side } from "./command-support.ts";
import { type RunningDashboard, startDashboard } from "./dashboard-server.ts";
import { storeWithASavedPipeline } from "./old-pipeline-store.ts";

const ROOT = join(import.meta.dirname, "..", "..");
const SOURCES = ["core/src", "dashboard/src", "dashboard/web"];
const READS_A_SAVED_PIPELINE = /pipeline\.json"|readPipelineVersions|DEFAULT_PIPELINE|pipelineOf\b|savePipeline/;

const REPORTS = [
  "summary",
  "start",
  "status",
  "steps",
  "paths",
  "paths?pictures",
  "board",
  "workflow",
  "workflow/graph",
  "inbox",
  "review",
  "home",
  "monitor",
  "asset?id=lantern",
  "asset-steps?asset=lantern",
  "asset-versions?asset=lantern",
];
const COMMANDS = [
  ["status"],
  ["board", "show"],
  ["gate", "list"],
  ["run", "list"],
  ["batch", "list"],
  ["batch", "run", "--dry-run"],
  ["asset", "list"],
  ["asset", "steps", "lantern"],
  ["asset", "versions", "lantern"],
  ["project", "show"],
];

type Board = {
  assets: { asset: string; stage: string | null; state: string; strip: { step: string }[]; next?: string }[];
  counts: Record<string, number>;
};
type Paths = { paths: { label: string; steps: { name: string }[] }[] };

describe("a store with a saved pipeline shows what ran", () => {
  let at: Side & { empty: string; saved: string };
  let dashboard: RunningDashboard;
  const ask = (path: string, project = "demo", more: RequestInit = {}) =>
    fetch(`${dashboard.base}/p/${project}/api/${path}`, more);
  const read = async <Report>(path: string, project = "demo") => (await (await ask(path, project)).json()) as Report;

  before(async () => {
    at = storeWithASavedPipeline();
    dashboard = await startDashboard(["--config", at.config]);
  });
  after(() => dashboard?.server.kill());

  test("every report and command works, names no saved stage, and leaves pipeline.json byte for byte", async () => {
    for (const path of REPORTS) {
      const answered = await ask(path);
      const body = await answered.text();
      assert.equal(answered.status, 200, `${path}: ${body}`);
      for (const { label } of SEVEN_STAGES) assert.ok(!body.includes(label), `${path} names ${label}`);
    }
    for (const command of COMMANDS) {
      const said = lines(at, ...command, "--project", "demo");
      for (const { label } of SEVEN_STAGES) assert.ok(!said.includes(label), `${command.join(" ")} names ${label}`);
    }
    assert.equal(readFileSync(savedPipelineFile(at.world.store), "utf8"), at.saved);
  });

  test("the routes of the editor are gone, and a save writes nothing", async () => {
    const send = { method: "POST", headers: { "content-type": "application/json", origin: dashboard.base } };
    const body = JSON.stringify({ base: 1, pipeline: { stages: [] } });
    assert.equal((await ask("pipeline")).status, 404);
    for (const path of ["pipeline", "pipeline/check"])
      assert.equal((await ask(path, "demo", { ...send, body })).status, 405);
    assert.equal(readFileSync(savedPipelineFile(at.world.store), "utf8"), at.saved);
  });

  test("a path is named by its own steps, and nothing says what a recipe would run next", async () => {
    const { paths } = await read<Paths>("paths");
    const named = paths.map(({ label, steps }) => [label, steps.map(({ name }) => name)]);
    assert.deepEqual(named, [
      ["concept to shape (2 steps)", ["concept", "shape"]],
      ["weld to engrave (2 steps)", ["weld", "engrave"]],
      ["tools-2", []],
    ]);
    assert.ok(paths.every((path) => !("next" in path)));
  });

  test("a card names the step an asset sits at, and next only what followed it on other assets", async () => {
    const { assets } = await read<Board>("board");
    const card = (asset: string) => assets.find((row) => row.asset === asset);
    assert.deepEqual([card("lantern")?.stage, card("lantern")?.state], ["concept", "waiting-for-you"]);
    assert.deepEqual([card("anvil")?.stage, card("anvil")?.next], [null, undefined]);
  });

  test("gate list names the step that waits, by its own name", () => {
    const gates = answer<{ id: string; label: string; waiting: { asset: string }[] }[]>(
      at,
      "gate",
      "list",
      "--project",
      "demo",
    );
    assert.deepEqual(
      gates.map(({ id, label, waiting }) => [id, label, waiting.map(({ asset }) => asset)]),
      [["concept", "Night drawing", ["lantern", "oil-lamp"]]],
    );
  });

  test("an empty store has no step, no gate and no column", async () => {
    assert.deepEqual((await read<Board>("board", "empty")).assets, []);
    assert.deepEqual((await read<Paths>("paths", "empty")).paths, []);
    assert.deepEqual(await read("workflow/graph", "empty").then((graph) => (graph as { nodes: object[] }).nodes), []);
    assert.equal(lines(at, "gate", "list", "--project", "empty").trim(), "no step waits for a decision");
  });
});

test("only the carry-over reads a saved pipeline", () => {
  const readers = SOURCES.flatMap((folder) =>
    readdirSync(join(ROOT, folder), { recursive: true, encoding: "utf8" })
      .filter((file) => file.endsWith(".ts"))
      .map((file) => join(folder, file))
      .filter((file) => READS_A_SAVED_PIPELINE.test(readFileSync(join(ROOT, file), "utf8"))),
  );
  assert.deepEqual(readers, [join("core/src", "runner", "carry-over.ts")]);
});
