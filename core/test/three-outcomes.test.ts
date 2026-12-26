import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { successorsOf } from "../src/replaced-batches.ts";
import type { Run, Step, StepFile } from "../src/steps.ts";
import { ruleOfPullRequest291 } from "./rule-of-pull-request-291.ts";
import { tempDir } from "./runner/support.ts";

const CURRENT = "current";
const BESIDE = "beside the current one";
const OLDER = "older";
const OF_NO_VERSION = "of no version";
const NONE = "none";
const PICTURES = [CURRENT, BESIDE, OLDER, OF_NO_VERSION, NONE];
const DRAWN = { current: [CURRENT], besideIt: [CURRENT, BESIDE], ofOtherVersions: [OLDER] };

const store = tempDir("three-outcomes");
const fileAt = (path: string, sha256: string, media: StepFile["media"], name = path): StepFile => {
  mkdirSync(dirname(join(store, path)), { recursive: true });
  writeFileSync(join(store, path), sha256);
  return { name, path, sha256, media };
};
const taking = (picture: string) => (picture === NONE ? [] : [fileAt(`${picture}.png`, picture, "image")]);

const step = (stage: string, change: Partial<Step>): Step => ({
  id: stage,
  stage,
  kind: "stage",
  label: stage,
  state: "queued",
  detail: "",
  inputs: [],
  outputs: [],
  checks: [],
  findings: [],
  decisions: [],
  ...change,
});
const failed = (stage: string, picture: string, change: Partial<Step> = {}) =>
  step(stage, {
    state: "failed",
    ended_at: "2026-01-01",
    inputs: taking(picture),
    work: { files: `${stage} work` },
    ...change,
  });
const model = (batch: string, stage: string, picture: string, change: Partial<Step> = {}) =>
  step(stage, {
    state: "done",
    ended_at: "2026-01-02",
    inputs: taking(picture),
    outputs: [fileAt(`${batch}/${stage}.glb`, `${batch} ${stage}`, "model")],
    ...change,
  });
const run = (batch: string, steps: Step[], change: Partial<Run> = {}): Run =>
  ({ batch, state: "done", round: batch, batch_cost: 0, steps, ...change }) as Run;

type Shape = { jobs: string[]; redo: boolean; later: { stage: string; picture: string; work?: string; at: string }[] };

function shapes(): Shape[] {
  const laterOnes = ["sculpt", "mesh", "game"].flatMap((stage) =>
    PICTURES.flatMap((picture) =>
      [undefined, "sculpt work"].flatMap((work) =>
        ["2026-01-02", "2025-12-31"].map((at) => ({ stage, picture, at, ...(work ? { work } : {}) })),
      ),
    ),
  );
  const pairs = laterOnes.flatMap((one, at) =>
    laterOnes
      .slice(at % 5)
      .filter((_, index) => index % 7 === 0)
      .map((other) => [one, other]),
  );
  return PICTURES.flatMap((job) =>
    [[job], [job, CURRENT]].flatMap((jobs) =>
      [true, false].flatMap((redo) =>
        [[], ...laterOnes.map((one) => [one]), ...pairs].map((later) => ({ jobs, redo, later })),
      ),
    ),
  );
}

const reportOf = ({ jobs, redo, later }: Shape, together: boolean) => {
  const names = ["sculpt", "rig"];
  const old = run(
    "old",
    jobs.map((picture, at) => failed(names[at] ?? "", picture, redo && at === 0 ? { asks_redo: true } : {})),
  );
  const made = later.map(({ stage, picture, work, at }, index) => {
    const batch = together ? "later" : `later-${index}`;
    return {
      batch,
      step: model(batch, index ? `${stage}-2` : stage, picture, {
        ended_at: at,
        ...(work ? { work: { files: work } } : {}),
      }),
    };
  });
  const newer = [...Map.groupBy(made, ({ batch }) => batch)].map(([batch, steps]) =>
    run(
      batch,
      steps.map(({ step }) => step),
    ),
  );
  const seen = run("seen", [model("seen", "sculpt", NONE), model("seen", "rig", NONE)]);
  return {
    assets: [
      { id: "lamp", kind: "prop", runs: [old, ...newer] },
      { id: "fan", kind: "prop", runs: [seen] },
    ],
  };
};

test("no shape that main keeps from a paid start is offered, but for the current picture and a redo", () => {
  let heldByMain = 0;
  let offeredAnew = 0;
  for (const shape of shapes())
    for (const together of [true, false]) {
      const report = reportOf(shape, together);
      const main = ruleOfPullRequest291(report as unknown as Parameters<typeof ruleOfPullRequest291>[0], store).get(
        "old",
      );
      if (!main) continue;
      heldByMain += 1;
      if (successorsOf(report, store, { picturesOf: () => DRAWN }).get("old")) continue;
      offeredAnew += 1;
      const said = JSON.stringify(shape);
      assert.ok(shape.jobs.includes(CURRENT), said);
      assert.ok(
        shape.later.every(({ picture, at }) => at < "2026" || picture === OLDER),
        said,
      );
    }
  assert.ok(heldByMain > 100, `${heldByMain} shapes compared`);
  assert.ok(offeredAnew > 0, "the exception is among them");
});

test("a redo that a person asked for is always offered", () => {
  for (const shape of shapes().filter(({ redo }) => redo))
    assert.equal(successorsOf(reportOf(shape, true), store, { picturesOf: () => DRAWN }).get("old"), undefined);
});
