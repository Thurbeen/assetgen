import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { before, describe, test } from "node:test";
import { sha256Of } from "../../core/src/references/library.ts";
import { lock, runnerLockName } from "../../core/src/runner/lock.ts";
import { batch, readManifestJson, stage, tempDir } from "../../core/test/runner/support.ts";
import { answer, fileOf, lines, projectWithRules, refusal, type Side, thurcast } from "./command-support.ts";

type StepRun = { asset: string; batch: string; round: string; stage: string; state: string; next: string };
type Runs = {
  runs: {
    batch: string;
    title?: string;
    steps: {
      kind: string;
      stage: string;
      label: string;
      state: string;
      error?: string;
      log?: string;
      placement?: string;
      inputs: { name: string; file?: string }[];
      outputs: { file?: string }[];
    }[];
  }[];
};
type Batches = { batches: { name: string }[] };

const ASSET = "lantern";
const KIND = "crate";
const NAME = "Reduce to 6 000 triangles";
const STEP = "reduce-to-6-000-triangles";
const TOOL = "mesh-reduce@0.3.1";

const APPENDS_A_LINE = `
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const [from, to] = process.argv.slice(2);
const files = readdirSync(from, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile());
const text = files.map((entry) => readFileSync(join(entry.parentPath, entry.name), "utf8")).join("");
writeFileSync(join(to, "mesh.txt"), text + "triangles " + process.env.THURCAST_SET_triangles + "\\n");
console.log("gpu [" + process.env.CUDA_VISIBLE_DEVICES + "]");
`;

const FAILS = `
console.log("read the mesh");
console.error("the mesh has a hole");
process.exit(3);
`;

const FAILS_THE_FIRST_TIME = `
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const [marker, to] = process.argv.slice(2);
if (!existsSync(marker)) {
  writeFileSync(marker, "");
  process.exit(1);
}
writeFileSync(join(to, "mesh.txt"), "whole");
`;

describe("an agent runs a step of its own", () => {
  let at: Side;
  let folder: string;
  let command: string[];

  const script = (name: string, source: string) => {
    const path = join(folder, name);
    writeFileSync(path, source);
    return path;
  };
  const step = (name: string, flags: string[], ...argv: string[]) => [
    "step",
    "run",
    ASSET,
    name,
    ...flags,
    "--",
    ...argv,
  ];
  const withTool = (...flags: string[]) => ["--tool", TOOL, ...flags];
  const recordOf = (round: string, name = STEP) => {
    const record = readManifestJson(at.world, ASSET).rounds[round]?.stages[name];
    assert.ok(record, `${ASSET} has no ${name} in round ${round}`);
    return record as typeof record & { tool: { name: string; version: string } };
  };
  const queued = () => answer<Batches>(at, "batch", "list").batches.length;
  const stepsOf = () =>
    answer<Runs>(at, "run", "show", ASSET).runs.flatMap((run) => run.steps.filter(({ kind }) => kind === "stage"));
  const text = (round: string, name = STEP) =>
    readFileSync(join(at.world.store, ASSET, name, round, "mesh.txt"), "utf8");
  const refused = (...args: string[]) => {
    const count = queued();
    const { error } = refusal(at, ...args);
    assert.equal(queued(), count, "nothing is queued");
    return error;
  };

  before(() => {
    at = projectWithRules();
    folder = tempDir("own-step");
    command = [process.execPath, script("reduce.mjs", APPENDS_A_LINE), "{in}", "{out}"];
    const spec = batch(at.world, "props-1", [{ id: ASSET, kind: KIND, params: {} }], [stage("shape")]);
    answer(at, "batch", "add", fileOf("batch.json", spec));
    answer(at, "batch", "run", "props-1");
  });

  test("the record holds the tool, the command, the set values and the hashes, and waits for the person", () => {
    const extra = script("notes.txt", "a thin handle\n");
    const ran = answer<StepRun>(
      at,
      ...step(NAME, withTool("--from", "shape", "--input", extra, "--set", "triangles=6000"), ...command),
    );
    assert.equal(ran.asset, ASSET);
    assert.equal(ran.stage, STEP);
    assert.equal(ran.state, "waiting for you");
    assert.match(ran.next, new RegExp(`review approve ${ASSET} ${ran.round} ${STEP}`));

    const record = recordOf(ran.round);
    assert.deepEqual(record.tool, { name: "mesh-reduce", version: "0.3.1" });
    assert.deepEqual(record.params, { command, triangles: 6000 });
    assert.equal(record.state, "checked");
    const shape = Object.entries(readManifestJson(at.world, ASSET).rounds.r1?.stages.shape?.outputs ?? {});
    assert.ok(shape.length > 0);
    assert.deepEqual(record.inputs, {
      "notes.txt": sha256Of(readFileSync(extra)),
      ...Object.fromEntries(shape.map(([path, sha256]) => [path.replace("shape/r1/", "shape/"), sha256])),
    });
    assert.deepEqual(record.outputs, { [`${STEP}/${ran.round}/mesh.txt`]: sha256Of(Buffer.from(text(ran.round))) });
    assert.match(text(ran.round), /a thin handle\n[\s\S]*triangles 6000\n$/);
    assert.equal(thurcast(at, "store", "verify").code, 0);
  });

  test("the steps of the asset list it after the one it took its input from, by the name it was given", () => {
    const steps = stepsOf();
    assert.deepEqual(
      steps.map(({ stage, label }) => [stage, label]),
      [
        ["shape", "shape"],
        [STEP, NAME],
      ],
    );
    assert.equal(steps[1]?.placement, "cpu");
    assert.match(steps[1]?.log ?? "", /gpu \[\]/, "a step on the CPU sees no GPU");
    assert.ok(steps[1]?.inputs.every(({ file }) => file && existsSync(file)));
    assert.match(lines(at, "run", "show", ASSET), new RegExp(NAME));
    const waiting = answer<{ waiting: { asset?: string; stage?: string }[] }>(at, "status").waiting;
    assert.ok(waiting.some(({ asset, stage }) => asset === ASSET && stage === STEP));
  });

  test("no pipeline file exists after a step ran", () => {
    assert.equal(existsSync(join(at.world.store, "_pipeline", "pipeline.json")), false);
  });

  test("the same step on the same files is refused, not run twice", () => {
    const extra = join(folder, "notes.txt");
    const again = step(NAME, withTool("--from", "shape", "--input", extra, "--set", "triangles=6000"), ...command);
    assert.match(refused(...again), /already.*round step-1/);
  });

  test("a rerun with a changed value is a new round with the same command", () => {
    const { batch: rerun } = answer<{ batch: string }>(at, "batch", "rerun", ASSET, STEP, "--set", "triangles=3000");
    answer(at, "batch", "run", rerun);
    const rounds = Object.entries(readManifestJson(at.world, ASSET).rounds).filter(([, { stages }]) => stages[STEP]);
    assert.equal(rounds.length, 2);
    const [round = ""] = rounds.at(-1) ?? [];
    assert.deepEqual(recordOf(round).params, { command, triangles: 3000 });
    assert.match(text(round), /triangles 3000\n$/);
    assert.equal(stepsOf().at(-1)?.label, NAME);
  });

  test("the rerun is the next version of the asset, compared with the one before by the value that changed", () => {
    type Pair = { step: string; changed: { settings: { text: string }[] } };
    const { a, b, steps } = answer<{ a: { version: number }; b: { version: number }; steps: Pair[] }>(
      at,
      "asset",
      "compare",
      ASSET,
    );
    assert.deepEqual([a.version, b.version], [1, 2]);
    assert.deepEqual(steps.find((pair) => pair.step === STEP)?.changed.settings, [
      { field: "triangles", what: "value", old: 6000, new: 3000, text: "triangles 6000 → 3000" },
    ]);
  });

  test("a step takes the newest result of the step it names", () => {
    const ran = answer<StepRun>(at, ...step("Scale", withTool("--from", NAME, "--set", "triangles=1"), ...command));
    assert.match(text(ran.round, "scale"), /triangles 3000\ntriangles 1\n$/);
  });

  test("a failing command gives a failed step with its error and its log", () => {
    const { code, error } = refusal(
      at,
      ...step("Fill holes", withTool(), process.execPath, script("fails.mjs", FAILS)),
    );
    assert.equal(code, 1);
    assert.match(error, /exit code 3.*the mesh has a hole/s);
    const failed = stepsOf().find(({ stage }) => stage === "fill-holes");
    assert.equal(failed?.state, "failed");
    assert.match(failed?.error ?? "", /the mesh has a hole/);
    assert.match(failed?.log ?? "", /read the mesh\nthe mesh has a hole/);
  });

  test("a command that failed can be run again as it was", () => {
    const flaky = step(
      "Mend",
      withTool(),
      process.execPath,
      script("flaky.mjs", FAILS_THE_FIRST_TIME),
      join(folder, "marker"),
      "{out}",
    );
    refusal(at, ...flaky);
    const ran = answer<StepRun>(at, ...flaky);
    assert.equal(ran.state, "waiting for you");
    assert.equal(text(ran.round, "mend"), "whole");
  });

  test("a command that cannot start, or leaves no file, is a failed step in words", () => {
    assert.match(refusal(at, ...step("Bend", withTool(), "no-such-tool", "{out}")).error, /cannot start.*no-such-tool/);
    assert.match(refusal(at, ...step("Idle", withTool(), process.execPath, "--version")).error, /no file in \{out\}/);
  });

  test("an input step that was never produced is refused by its name", () => {
    assert.match(refused(...step(NAME, withTool("--from", "retopo"), ...command)), /lantern has no produced retopo/);
  });

  test("a missing or unclear part of the request is refused in words", () => {
    assert.match(refused(...step(NAME, [], ...command)), /--tool NAME@VERSION/);
    assert.match(refused(...step(NAME, ["--tool", "mesh-reduce"], ...command)), /--tool NAME@VERSION/);
    assert.match(refused(...step("Shape", withTool(), ...command)), /shape.*another name/i);
    assert.match(refused(...step("…", withTool(), ...command)), /a letter or a digit/);
    assert.match(refused(...step(NAME, withTool("--set", "command=ls"), ...command)), /command/);
    assert.match(refused(...step(NAME, withTool("--set", "a-b=1"), ...command)), /a-b/);
    assert.match(refused(...step(NAME, withTool("--input", join(folder, "none.txt")), ...command)), /none\.txt/);
    assert.match(refused(...step(NAME, withTool("--placement", "rented"), ...command)), /never rents/);
    assert.match(refused("step", "run", "oil-lamp", NAME, "--tool", TOOL, "--", ...command), /--kind/);
  });

  test("a step on this computer's GPU waits while another program holds the card", () => {
    const flags = withTool("--gpu", "--title", "Lantern, second try");
    writeFileSync(at.world.gpuUsers, "4242, 900, another-program\n");
    const held = answer<StepRun & { reason?: string }>(at, ...step("Bake light", flags, ...command));
    assert.equal(held.state, "queued");
    assert.match(held.reason ?? "", /GPU is in use/);
    assert.match(held.next, new RegExp(`batch run ${held.batch}`));
    writeFileSync(at.world.gpuUsers, "");
    answer(at, "batch", "run", held.batch);
    const run = answer<Runs>(at, "run", "show", ASSET).runs.find(({ batch }) => batch === held.batch);
    assert.equal(run?.title, "Lantern, second try");
    assert.equal(run?.steps[0]?.placement, "local");
    assert.equal(run?.steps[0]?.state, "done");
  });

  test("while a run works on the store the step waits in the queue, once", async () => {
    const runner = await lock(runnerLockName(at.world.store), "a test");
    try {
      const waits = step("Polish", withTool("--set", "triangles=2"), ...command);
      const first = answer<StepRun>(at, ...waits);
      assert.equal(first.state, "queued");
      assert.match(first.next, new RegExp(`batch run ${first.batch}`));
      assert.match(refused(...waits), new RegExp(`already queued.*${first.batch}`));
    } finally {
      await runner.release();
    }
  });

  test("a rerun repeats the step that made the result, not a later one that failed", () => {
    const good = script("good.txt", "good\n");
    const bad = script("bad.txt", "bad\n");
    const fails = [process.execPath, script("fails.mjs", FAILS)];
    const made = answer<StepRun>(at, ...step("Fit", withTool("--input", good, "--set", "triangles=1"), ...command));
    const later = ["--tool", "mesh-reduce@0.4.0", "--input", bad, "--set", "smooth=9"];
    refusal(at, ...step("Fit", later, ...fails));
    refusal(at, ...step("Fit", withTool("--set", "smooth=9"), ...fails));
    refusal(at, ...step("Fit", withTool("--input", good, "--set", "smooth=9"), ...fails));
    const { batch: rerun } = answer<{ batch: string }>(at, "batch", "rerun", ASSET, "fit", "--set", "triangles=1.10");
    assert.ok(rerun.startsWith(`${made.batch}.`), `${rerun} repeats ${made.batch}`);
    answer(at, "batch", "run", rerun);
    const again = recordOf(`${made.round}-2`, "fit");
    assert.deepEqual(again.tool, { name: "mesh-reduce", version: "0.3.1" });
    assert.deepEqual(again.params, { command, triangles: "1.10" });
    assert.deepEqual(again.inputs, recordOf(made.round, "fit").inputs);
  });

  test("the command gets each value as it was typed", () => {
    const flags = withTool(
      "--set",
      "triangles=1.10",
      "--set",
      "id=12345678901234567890",
      "--set",
      "seed=7",
      "--set",
      'mark="a"',
    );
    const ran = answer<StepRun>(at, ...step("Number", flags, ...command));
    assert.deepEqual(recordOf(ran.round, "number").params, {
      command,
      triangles: "1.10",
      id: "12345678901234567890",
      seed: 7,
      mark: '"a"',
    });
    assert.match(text(ran.round, "number"), /triangles 1\.10\n$/);
  });

  test("a stage of the pipeline keeps its numbers in a rerun when a step of your own has its name", () => {
    const spec = batch(at.world, "props-2", [{ id: ASSET, kind: KIND, params: {} }], [stage("retopo")]);
    answer(at, "batch", "add", fileOf("batch-2.json", spec));
    answer(at, "batch", "run", "props-2");
    refusal(at, ...step("Retopo", withTool(), process.execPath, script("fails.mjs", FAILS)));
    const { batch: rerun } = answer<{ batch: string }>(at, "batch", "rerun", ASSET, "retopo", "--set", "faces=8e3");
    answer(at, "batch", "run", rerun);
    const faces = Object.values(readManifestJson(at.world, ASSET).rounds).map(
      ({ stages }) => stages.retopo?.params?.faces,
    );
    assert.ok(faces.includes(8000), JSON.stringify(faces));
  });

  test("a program written in the command itself may be long", () => {
    const source = `const text = "${"x".repeat(400)}"; require("node:fs").writeFileSync(process.argv[1] + "/mesh.txt", text)`;
    const ran = answer<StepRun>(at, ...step("Inline", withTool(), process.execPath, "-e", source, "{out}"));
    assert.equal(text(ran.round, "inline").length, 400);
  });

  test("a result that no later step could take is a failed step", () => {
    const source = `require("node:fs").writeFileSync(process.argv[1] + "/my file.txt", "x")`;
    const { error } = refusal(at, ...step("Spaced", withTool(), process.execPath, "-e", source, "{out}"));
    assert.match(error, /my file\.txt/);
  });

  test("a named card is refused, since this computer's GPU is the only choice", () => {
    assert.match(refused(...step(NAME, withTool("--gpu=other-card"), ...command)), /--gpu/);
  });

  test("the help names the command and its flags", () => {
    const help = lines(at, "step", "--help");
    for (const word of [
      "step run ASSET NAME",
      "--tool",
      "--from",
      "--input",
      "--set",
      "--title",
      "--gpu",
      "{in}",
      "{out}",
    ])
      assert.ok(help.includes(word), word);
  });
});
