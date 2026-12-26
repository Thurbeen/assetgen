import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { finishedElsewhere } from "../src/finished-elsewhere.ts";
import { successorsOf } from "../src/replaced-batches.ts";
import type { Run, Step, StepFile } from "../src/steps.ts";
import { tempDir } from "./runner/support.ts";

type Picture = "current" | "older";
type Job = { stage: string; pictures: Picture[]; asksRedo?: boolean; cannotStart?: boolean };
type Later = {
  stage: string;
  picture: Picture;
  sameWorkAs?: string;
  state?: "sent back" | "undated" | "shared with the old batch" | "from before";
};
type Outcome = "made again" | "in doubt" | "offered";

const JOB_NAMES = ["sculpt", "hull", "cap"];
const DRAWN = { current: ["current"], besideIt: ["current"], ofOtherVersions: ["older"] };
const store = tempDir("pairing-rule");
const known = new Set<string>();
const fileAt = (path: string, sha256: string, media: StepFile["media"]): StepFile => {
  if (!known.has(path)) {
    mkdirSync(dirname(join(store, path)), { recursive: true });
    writeFileSync(join(store, path), sha256);
    known.add(path);
  }
  return { name: path, path, sha256, media };
};
const step = (stage: string, change: Partial<Step>): Step => ({
  id: stage,
  stage,
  kind: "stage",
  label: stage,
  state: "done",
  detail: "",
  inputs: [],
  outputs: [],
  checks: [],
  findings: [],
  decisions: [],
  ...change,
});
const taking = (pictures: Picture[]) => pictures.map((each) => fileAt(`${each}.png`, each, "image"));
const modelAt = (path: string) => [fileAt(path, path, "model")];
const run = (batch: string, steps: Step[]): Run =>
  ({ batch, state: "done", round: batch, batch_cost: 0, steps }) as unknown as Run;

type Store = { jobs: Job[]; later: Later[]; order: number[] };

function reportOf({ jobs, later, order }: Store) {
  const failed = jobs.map(({ stage, pictures, asksRedo }) =>
    step(stage, {
      state: "failed",
      ended_at: "2026-01-02",
      inputs: taking(pictures),
      work: { files: `${stage} work` },
      ...(asksRedo ? { asks_redo: true } : {}),
    }),
  );
  const isShared = later.some(({ state }) => state === "shared with the old batch");
  const base = step("base", { ended_at: "2026-01-01", outputs: modelAt("old/base.glb") });
  const old = run("old", [...failed, ...(isShared ? [base] : [])]);
  const runs = later.map(({ stage, picture, sameWorkAs, state }, index) => {
    const ended_at = state === "from before" ? "2025-12-31" : `2026-01-0${3 + index}`;
    const outputs = modelAt(state === "shared with the old batch" ? "old/base.glb" : `later-${index}/${stage}.glb`);
    return run(`later-${index}`, [
      step(stage, {
        inputs: taking([picture]),
        outputs,
        ...(state === "undated" ? {} : { ended_at }),
        ...(state === "sent back" ? { refused: true } : {}),
        ...(sameWorkAs ? { work: { files: `${sameWorkAs} work` } } : {}),
      }),
    ]);
  });
  const seen = run(
    "seen",
    JOB_NAMES.map((stage) => step(stage, { outputs: modelAt(`seen/${stage}.glb`) })),
  );
  const ordered = order.flatMap((index) => runs[index] ?? []);
  return {
    assets: [
      { id: "lamp", runs: [old, ...ordered] },
      { id: "fan", runs: [seen] },
    ],
  };
}

function everyWay(jobs: Job[], results: Later[], fits: (job: Job, result: Later) => boolean): Map<Job, Later>[] {
  const [job, ...rest] = jobs;
  if (!job) return [new Map()];
  const unserved = everyWay(rest, results, fits);
  const served = results
    .filter((result) => fits(job, result))
    .flatMap((result) =>
      everyWay(
        rest,
        results.filter((each) => each !== result),
        fits,
      ).map((way) => new Map([...way, [job, result]])),
    );
  return [...unserved, ...served];
}

function outcomeByTheRule({ jobs, later }: Store, mainHolds: boolean): Outcome {
  const isGood = ({ state }: Later) => state === undefined;
  const isKnownToBeEarlierOrOwn = ({ state }: Later) =>
    state === "from before" || state === "shared with the old batch";
  const isOfTheCurrentOnly = ({ pictures }: Job) => pictures.every((picture) => picture === "current");
  const fits = (job: Job, result: Later) =>
    !job.asksRedo &&
    isGood(result) &&
    (result.stage === job.stage ||
      result.sameWorkAs === job.stage ||
      (result.stage === "game" && job.pictures.includes(result.picture)));
  const mayBe = (job: Job, result: Later) =>
    !job.asksRedo &&
    (isGood(result) || result.state === "undated") &&
    !(isOfTheCurrentOnly(job) && result.picture === "older");
  const all = everyWay(jobs, later, fits);
  const most = Math.max(...all.map(({ size }) => size));
  const ways = all.filter(({ size }) => size === most);
  const ruledExceptions = (job: Job) =>
    job.asksRedo ||
    (isOfTheCurrentOnly(job) &&
      later.filter((each) => !isKnownToBeEarlierOrOwn(each)).every(({ picture }) => picture === "older"));
  const outcomeOf = (job: Job): Outcome => {
    if (ways.every((way) => way.has(job))) return "made again";
    const isPossible = (way: Map<Job, Later>) => {
      const given = new Set(way.values());
      return way.has(job) || later.some((result) => !given.has(result) && mayBe(job, result));
    };
    if (ways.some(isPossible)) return "in doubt";
    return mainHolds && !ruledExceptions(job) ? "in doubt" : "offered";
  };
  const counted = jobs.filter(({ asksRedo, cannotStart }) => asksRedo || !cannotStart);
  const outcomes = (counted.length ? counted : jobs).map(outcomeOf);
  if (outcomes.includes("offered")) return "offered";
  return outcomes.every((outcome) => outcome === "made again") ? "made again" : "in doubt";
}

function answerOf(made: Store) {
  const report = reportOf(made);
  const cannotStart = new Set(made.jobs.filter((job) => job.cannotStart).map(({ stage }) => stage));
  const found = successorsOf(report, store, {
    picturesOf: () => DRAWN,
    wouldStart: (_batch, _asset, stage) => !cannotStart.has(stage),
  }).get("old");
  const outcome: Outcome = found?.redone_by ? "made again" : found?.maybe_by ? "in doubt" : "offered";
  return { outcome, named: found, mainHolds: finishedElsewhere(report, store).has("old") };
}

function isRuledOut({ jobs, later }: Store) {
  const laterOnes = later.filter(({ state }) => state !== "from before" && state !== "shared with the old batch");
  return (
    jobs.some(({ asksRedo }) => asksRedo) ||
    (laterOnes.every(({ picture }) => picture === "older") &&
      jobs.some(({ pictures }) => pictures.every((picture) => picture === "current")))
  );
}

function check(made: Store) {
  const said = JSON.stringify(made);
  const { outcome, named, mainHolds } = answerOf(made);
  assert.equal(outcome, outcomeByTheRule(made, mainHolds), said);
  if (mainHolds && outcome === "offered") assert.ok(isRuledOut(made), `main holds it back: ${said}`);
  return { said, named, outcome, mainHolds };
}

const permutations = (items: number[]): number[][] =>
  items.length < 2
    ? [items]
    : items.flatMap((item) => permutations(items.filter((each) => each !== item)).map((rest) => [item, ...rest]));

function checkInEveryOrder(jobs: Job[], later: Later[]) {
  const answers = permutations(later.map((_, index) => index)).map((order) => check({ jobs, later, order }));
  for (const { named, said } of answers) assert.deepEqual(named, answers[0]?.named, `another order: ${said}`);
  return answers;
}

const LATER: Later[] = (["current", "older"] as const).flatMap((picture) => [
  { stage: "sculpt", picture },
  { stage: "sculpt", picture, sameWorkAs: "hull" },
  { stage: "mesh", picture },
  { stage: "mesh", picture, sameWorkAs: "sculpt" },
  { stage: "game", picture },
  { stage: "mesh", picture, state: "sent back" as const },
  { stage: "mesh", picture, state: "undated" as const },
  { stage: "mesh", picture, state: "shared with the old batch" as const },
  { stage: "sculpt", picture, state: "from before" as const },
]);
const PICTURES: Picture[][] = [["current"], ["older"], ["current", "older"]];
const jobsWith = (pictures: Picture[][]): Job[] =>
  pictures.map((each, index) => ({ stage: JOB_NAMES[index] ?? "", pictures: each }));
const JOBS: Job[][] = [
  ...PICTURES.map((one) => jobsWith([one])),
  ...PICTURES.flatMap((one) => PICTURES.map((other) => jobsWith([one, other]))),
  jobsWith([["current"], ["current"], ["current"]]),
  jobsWith([["current", "older"], ["current"], ["older"]]),
];

const choices = (count: number, from = 0): Later[][] =>
  count === 0
    ? [[]]
    : LATER.flatMap((one, index) =>
        index < from ? [] : choices(count - 1, index).map((rest) => [{ ...one }, ...rest.map((each) => ({ ...each }))]),
      );

test("every small store gets the outcome that trying every way gives, in every order", () => {
  const seen = { "made again": 0, "in doubt": 0, offered: 0, heldByMain: 0 };
  for (const jobs of JOBS)
    for (const count of [0, 1, 2, 3])
      for (const later of choices(count))
        for (const { outcome, mainHolds } of checkInEveryOrder(jobs, later)) {
          seen[outcome] += 1;
          if (mainHolds) seen.heldByMain += 1;
        }
  for (const [what, times] of Object.entries(seen)) assert.ok(times > 100, `${what}: ${times} stores`);
});

function randomFrom(seed: number) {
  let state = seed;
  return (below: number) => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return Math.floor((state / 2 ** 32) * below);
  };
}

for (const seed of [1, 2, 3])
  test(`larger random stores do too, seed ${seed}`, () => {
    const random = randomFrom(seed);
    const oneOf = <Item>(items: Item[]): Item => items[random(items.length)] as Item;
    for (let round = 0; round < 1500; round += 1) {
      const jobs = jobsWith(JOB_NAMES.slice(0, 1 + random(3)).map(() => oneOf(PICTURES))).map((job) => ({
        ...job,
        asksRedo: random(8) === 0,
        cannotStart: random(5) === 0,
      }));
      const later = Array.from({ length: 4 + random(3) }, (): Later => {
        const state = random(4) === 0 ? oneOf(LATER.flatMap((each) => each.state ?? [])) : undefined;
        return {
          stage: oneOf([...JOB_NAMES, "mesh", "game"]),
          picture: oneOf(["current", "older"]),
          ...(random(3) === 0 ? { sameWorkAs: oneOf(JOB_NAMES) } : {}),
          ...(state ? { state } : {}),
        };
      });
      const order = later.map((_, index) => index);
      const inOrder = check({ jobs, later, order });
      const shuffled = check({ jobs, later, order: order.toSorted(() => random(3) - 1) });
      assert.deepEqual(shuffled.named, inOrder.named, `another order: ${shuffled.said}`);
    }
  });
