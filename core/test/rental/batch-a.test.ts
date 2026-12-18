import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { parseProject } from "../../src/project/index.ts";
import type { DryRun } from "../../src/rental/dry-run.ts";
import type { RunReport } from "../../src/runner/runner.ts";
import type { Batch } from "../../src/runner/schema.ts";
import { batchA, type BatchAAsset } from "../../src/workers/klein/index.ts";
import { addBatch, cliJson, readManifestJson, type World } from "../runner/support.ts";
import {
  creations,
  enabled,
  instanceRecords,
  PRICE_PER_HOUR,
  present,
  rentalWorld,
  rentedWorker,
  RTX_4090,
  standInCutout,
  startProvider,
  writeSettings,
} from "./support.ts";

const profile = parseProject(join(import.meta.dirname, "..", "..", "..", "examples", "tabletop", "project.json"));

const PREVIEW = "preview/r1/design-2.png";

function approvedPreview(world: World, asset: string): BatchAAsset["reference"] {
  const bytes = Buffer.from(`design 2 of ${asset}`);
  mkdirSync(join(world.store, asset, "preview", "r1"), { recursive: true });
  writeFileSync(join(world.store, asset, PREVIEW), bytes);
  return { file: PREVIEW, sha256: createHash("sha256").update(bytes).digest("hex") };
}

function batchWithGate2(world: World, assets: string[]): Batch {
  return batchA({
    name: "a1",
    project: "Tabletop",
    round: "r1",
    profile,
    rental: present(rentedWorker().rental),
    cutout: standInCutout(world),
    assets: assets.map((id, index) => ({
      id,
      kind: "meeple",
      prompt: `a ${id} meeple`,
      seed: 10 + index,
      reference: approvedPreview(world, id),
    })),
  });
}

const outputsOf = (world: World, asset: string, stageName: string) =>
  Object.keys(readManifestJson(world, asset).rounds["r1"]?.stages[stageName]?.outputs ?? {}).sort();

test("batch A redraws the approved preview with 2 seeds and draws back, left and right of each on one rented instance, deleted while gate 2 waits", async (t) => {
  const world = rentalWorld();
  const provider = await startProvider(t);
  writeSettings(world, enabled(provider));
  addBatch(world, batchWithGate2(world, ["scout", "ranger"]));

  const run = cliJson<RunReport>(world, "run");

  assert.equal(run.code, 0, run.stderr + JSON.stringify(run.report));
  for (const asset of ["scout", "ranger"]) {
    const params = present(readManifestJson(world, asset).rounds["r1"]?.stages["concept"]).params;
    const seed = params["seed"] as number;
    assert.deepEqual(outputsOf(world, asset, "concept"), ["concept/r1/seed-1.png", "concept/r1/seed-2.png"]);
    assert.deepEqual(
      (params["draws"] as { references: string[]; seed: number }[]).map(({ references, seed }) => ({
        references,
        seed,
      })),
      [
        { references: ["preview/design-2.png"], seed },
        { references: ["preview/design-2.png"], seed: seed + 1 },
      ],
    );
    assert.deepEqual(
      outputsOf(world, asset, "views"),
      ["back", "left", "right"]
        .flatMap((side) => [`views/r1/seed-1-${side}.png`, `views/r1/seed-2-${side}.png`])
        .sort(),
    );
    assert.equal(readManifestJson(world, asset).rounds["r1"]?.stages["cutout"]?.state, "checked");
  }
  const state = await provider.state();
  assert.equal(creations(state).length, 1);
  assert.deepEqual(state.pods, []);
  assert.equal(state.completed.length, 4);
  assert.deepEqual(
    state.inputs.filter((input) => input.name === "preview/design-2.png").map((input) => input.whole),
    [true, true],
  );
  const [record] = instanceRecords(world);
  assert.equal(record?.ended, "drained");
  const [rental] = run.report.rentals;
  assert.equal(rental?.outcome, "drained");
  assert.ok((rental?.billed_seconds ?? 0) > 0);

  writeFileSync(join(world.store, "scout", PREVIEW), "drawn over after batch A ran");
  const again = cliJson<RunReport>(world, "run");
  assert.equal(again.code, 0, JSON.stringify(again.report));
  assert.deepEqual(again.report.waiting, []);
  assert.equal(creations(await provider.state()).length, 1);
});

test("an input cut short on its way to the instance is sent again before the job is posted", async (t) => {
  const world = rentalWorld();
  const provider = await startProvider(t, { cut_input_transfers: 2 });
  writeSettings(world, enabled(provider));
  addBatch(world, batchWithGate2(world, ["scout"]));

  const run = cliJson<RunReport>(world, "run");

  assert.equal(run.code, 0, run.stderr + JSON.stringify(run.report));
  const state = await provider.state();
  assert.deepEqual(
    state.inputs.filter((input) => input.name === "preview/design-2.png").map((input) => input.whole),
    [false, false, true],
  );
  assert.equal(instanceRecords(world)[0]?.transfers?.retries, 2);
  assert.equal(readManifestJson(world, "scout").rounds["r1"]?.stages["cutout"]?.state, "checked");
});

test("an input that never reaches the instance whole fails its job unposted, and the instance is still deleted", async (t) => {
  const world = rentalWorld();
  const provider = await startProvider(t, { cut_input_transfers: 100 });
  writeSettings(world, enabled(provider));
  addBatch(world, batchWithGate2(world, ["scout"]));

  const run = cliJson<RunReport>(world, "run");

  assert.equal(run.code, 1);
  assert.match(
    run.report.failed[0]?.error ?? "",
    /the input preview\/design-2\.png did not reach the instance whole after 3 transfers: it arrived as [0-9a-f]{64}/,
  );
  const state = await provider.state();
  assert.equal(state.inputs.length, 3);
  assert.deepEqual(state.posts, []);
  assert.deepEqual(state.pods, []);
});

test("batch A creates no instance when its projection passes the ceiling", async (t) => {
  const world = rentalWorld();
  const provider = await startProvider(t);
  writeSettings(world, enabled(provider, { ceiling: 0.01 }));
  addBatch(world, batchWithGate2(world, ["scout"]));

  const run = cliJson<RunReport>(world, "run");

  assert.equal(run.code, 1);
  assert.equal(creations(await provider.state()).length, 0);
  assert.equal(run.report.rentals[0]?.outcome, "refused");
});

test("batch A rents nothing for a redraw whose preview changed after it was approved", async (t) => {
  const world = rentalWorld();
  const provider = await startProvider(t);
  writeSettings(world, enabled(provider, { prices: { [RTX_4090]: PRICE_PER_HOUR } }));
  addBatch(world, batchWithGate2(world, ["scout"]));
  writeFileSync(join(world.store, "scout", PREVIEW), "drawn over by hand");

  const dryRun = cliJson<DryRun>(world, "run", "--dry-run");
  const run = cliJson<RunReport>(world, "run");

  assert.deepEqual(dryRun.report.rentals, []);
  assert.equal(creations(await provider.state()).length, 0);
  assert.equal(run.report.waiting.find((waiting) => waiting.stage === "views")?.reason, "concept is not produced yet");
  assert.match(
    run.report.waiting.find((waiting) => waiting.stage === "concept")?.reason ?? "",
    /preview\/r1\/design-2\.png changed after it was pinned/,
  );
});

test("a pinned input whose name climbs out of the job folder is refused when queued", () => {
  const world = rentalWorld();
  const batch = batchWithGate2(world, ["scout"]);
  const [asset] = batch.assets;
  const queued = addBatch(world, {
    ...batch,
    assets: [{ ...present(asset), inputs: { concept: { "../escape.png": approvedPreview(world, "scout") } } }],
  });
  assert.equal(queued.code, 1);
  assert.match(queued.stderr, /inputs\/concept/);
});
