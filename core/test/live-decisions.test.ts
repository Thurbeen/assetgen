import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { stepsReport } from "../src/steps.ts";
import { waitsForAPerson } from "../src/undecided.ts";
import { makeTempDir } from "./fixture-store.ts";
import { at, NOW } from "./live-store.ts";

const SHA = "a".repeat(64);
const PICTURE = { concept: "concept.png" };
const MODEL = { ...PICTURE, shape: "shape.glb", game: "game.glb" };
type Round = { stages: Record<string, string>; approved?: true };

function write(path: string, content: unknown) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(content));
}

function liveStoreOf(asset: string, rounds: Round[]): string {
  const store = join(makeTempDir(), "store");
  const named = rounds.map((round, index) => ({ ...round, name: `r${index + 1}`, made: at(60 - 10 * index) }));
  const record = (round: string, stage: string, file: string) => ({
    status: "done",
    prompt: "a made-up prop",
    seed: 1,
    model: "fixture-model",
    model_revision: null,
    params: {},
    metrics: {},
    assetgen_commit: null,
    files: { [`${stage}/${round}/${file}`]: SHA },
  });
  write(join(store, asset, "manifest.json"), {
    project: "Fixture",
    id: asset,
    kind: "prop",
    rounds: Object.fromEntries(
      named.map(({ name, stages }) => [
        name,
        {
          label: name,
          user_prompt: "",
          profile: "generic",
          stages: Object.fromEntries(Object.entries(stages).map(([stage, file]) => [stage, record(name, stage, file)])),
        },
      ]),
    ),
  });
  for (const { name, stages, made } of named)
    write(join(store, asset, "work", name, "asset.json"), {
      prompt: `a ${asset}`,
      stages: Object.fromEntries(
        Object.keys(stages).map((stage) => [stage, { status: "done", metrics: {}, started_at: made, ended_at: made }]),
      ),
    });
  write(join(store, "_pipeline", "approvals.json"), {
    version: 1,
    entries: named.flatMap(({ name, approved }) =>
      approved
        ? [{ asset, round: name, views: ["front"], decision: "approved", comment: "", view_comments: {}, at: at(1) }]
        : [],
    ),
  });
  return store;
}

function readingOf(rounds: Round[]) {
  const report = stepsReport(liveStoreOf("lantern", rounds), NOW, {});
  const runs = report.assets.flatMap((asset) => asset.runs);
  const steps = runs.flatMap((run) => run.steps);
  const asks = runs.flatMap((run) => run.steps.filter((step) => waitsForAPerson(run, step)));
  return {
    asks: asks.map(({ round, stage }) => `${round} ${stage}`).toSorted(),
    asksNothing: steps
      .flatMap(({ gate, round, notAsked }) => (gate === "owner" && notAsked ? [`${round}: ${notAsked.why}`] : []))
      .toSorted(),
  };
}

test("a live store asks for its newest picture and its newest 3D result, and says why the others do not", () => {
  assert.deepEqual(readingOf([{ stages: PICTURE }, { stages: PICTURE }, { stages: MODEL }, { stages: MODEL }]), {
    asks: ["r2 concept", "r4 game"],
    asksNothing: ["r1: replaced by Version 2", "r3: replaced by Version 4"],
  });
});

test("the 3D approval of a live round covers its older waiting pictures, and a later picture asks", () => {
  assert.deepEqual(
    readingOf([{ stages: PICTURE }, { stages: PICTURE }, { stages: MODEL, approved: true }, { stages: PICTURE }]),
    {
      asks: ["r4 concept"],
      asksNothing: ["r1: covered by the 3D approval of Version 3", "r2: covered by the 3D approval of Version 3"],
    },
  );
});
