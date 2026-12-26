import assert from "node:assert/strict";
import { appendFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import { stepsReport } from "../../core/src/steps.ts";
import { waitsForAPerson } from "../../core/src/undecided.ts";
import { addBatch, batch, cli, makeWorld, readManifestJson, review, stage } from "../../core/test/runner/support.ts";
import type { World } from "../../core/test/runner/support.ts";
import { ROUTES } from "../src/api.ts";
import { inbox } from "../src/inbox.ts";
import { status } from "../src/status.ts";
import { configOf } from "./replaced-store.ts";

const ASSET = "oil-lamp";

function made(world: World, name: string, step: string, file: string) {
  const stages = [stage(step, { gate: "owner", params: { files: [file] } })];
  assert.equal(addBatch(world, batch(world, name, [ASSET], stages, { round: name })).code, 0);
  cli(world, "run");
}

function reviewedThenChanged(world: World, round: string) {
  const outputs = readManifestJson(world, ASSET).rounds[round]?.stages.concept?.outputs ?? {};
  review(world, [{ asset: ASSET, round, stage: "concept", decision: "approved", outputs }]);
  cli(world, "run");
  for (const path of Object.keys(outputs)) appendFileSync(join(world.store, ASSET, path), " ");
}

function askedBy(world: World) {
  const config = configOf(world);
  const only = (steps: { stage: string | null }[]) => steps.map(({ stage: step }) => step);
  return {
    status: status(config).waiting.flatMap(({ stage: step }) => step ?? []),
    review: only(inbox(config).groups.flatMap(({ items }) => items)),
    gates: only(ROUTES["GET /api/workflow"]({ config } as never).gates.flatMap(({ waiting }) => waiting)),
    report: stepsReport(world.store).assets.flatMap(({ runs }) =>
      runs.flatMap((run) => run.steps.filter((step) => waitsForAPerson(run, step)).map(({ stage: step }) => step)),
    ),
  };
}
const everywhere = (steps: string[]) => ({ status: steps, review: steps, gates: steps, report: steps });

describe("a picture whose review is void because its file changed", () => {
  test("asks again everywhere when no model was made", () => {
    const world = makeWorld();
    made(world, "picture-1", "concept", "concept.png");
    reviewedThenChanged(world, "picture-1");
    assert.deepEqual(askedBy(world), everywhere(["concept"]));
  });

  test("is one item with the model made after it, in every list", () => {
    const world = makeWorld();
    made(world, "picture-1", "concept", "concept.png");
    reviewedThenChanged(world, "picture-1");
    made(world, "model-1", "game", "game.glb");
    assert.deepEqual(askedBy(world), everywhere(["game"]));
    const gate = stepsReport(world.store)
      .assets.flatMap(({ runs }) => runs.flatMap(({ steps }) => steps))
      .find(({ kind, stage: step }) => kind === "gate" && step === "game");
    assert.match(gate?.detail ?? "", /its picture: approval void: concept\/picture-1\/concept.png changed/);
  });

  test("and a file that is gone is never settled in silence", () => {
    const world = makeWorld();
    made(world, "picture-1", "concept", "concept.png");
    reviewedThenChanged(world, "picture-1");
    rmSync(join(world.store, ASSET, "concept", "picture-1", "concept.png"));
    const gate = stepsReport(world.store).assets[0]?.runs[0]?.steps.find(({ kind }) => kind === "gate");
    assert.match(gate?.detail ?? "", /concept.png was not found \(no bulk folder given\)/);
    const { without_files } = status(configOf(world));
    assert.equal(without_files.length, 1);
  });

  test("still asks beside a newer version of the picture that the model was made from", () => {
    const world = makeWorld();
    made(world, "picture-1", "concept", "concept.png");
    made(world, "model-1", "game", "game.glb");
    made(world, "picture-2", "concept", "concept-again.png");
    reviewedThenChanged(world, "picture-2");
    assert.deepEqual(askedBy(world).status.toSorted(), ["concept", "game"]);
  });
});
