import { writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  addBatch,
  batch,
  cli,
  makeWorld,
  readManifestJson,
  review,
  stage,
  tempDir,
  type World,
} from "../../core/test/runner/support.ts";
import type { Config } from "../src/config.ts";
import { loadDashboard } from "../src/config.ts";
import { markedPng } from "./browser.ts";

export const PICTURE_STAGE = "concept";
export const roundOf = (version: number) => `r${version}`;
export const batchOf = (version: number) => `draw-${version}`;

const drawing = (file: string, seed: number, asset: string, isBroken: boolean) => ({
  id: asset,
  kind: "prop",
  params: {
    [PICTURE_STAGE]: isBroken ? { seed, fail: "out of memory" } : { seed, copies: { "concept.png": file } },
  },
});

export function draw(world: World, version: number, assets: string[], broken: string[] = []): void {
  const picture = join(tempDir("replaced-picture"), "concept.png");
  writeFileSync(picture, markedPng(64 + version, 64 + version));
  const drawn = [...assets, ...broken].map((asset) => drawing(picture, version, asset, broken.includes(asset)));
  const stages = [stage(PICTURE_STAGE, { gate: "owner", params: { files: [] } })];
  const added = addBatch(world, batch(world, batchOf(version), drawn, stages, { round: roundOf(version) }));
  if (added.code !== 0) throw new Error(added.stderr);
  cli(world, "run");
}

export function decide(world: World, asset: string, version: number, decision: "approved" | "redo", comment = "") {
  const round = roundOf(version);
  const outputs = readManifestJson(world, asset).rounds[round]?.stages[PICTURE_STAGE]?.outputs ?? {};
  review(world, [{ asset, round, stage: PICTURE_STAGE, decision, outputs, comment }]);
}

export function configFileOf(world: World): string {
  const file = join(tempDir("replaced-config"), "dashboard.json");
  writeFileSync(file, JSON.stringify({ projects: [{ id: "demo", name: "Demo", store: world.store }] }));
  return file;
}

export const configOf = (world: World): Config => loadDashboard(configFileOf(world), undefined).projects[0] as Config;

export function storeWithReplacedVersions(): World {
  const world = makeWorld();
  draw(world, 1, ["lantern", "anvil", "oil-lamp", "kettle"]);
  draw(world, 2, ["lantern", "anvil", "oil-lamp"]);
  draw(world, 3, ["lantern", "anvil"], ["oil-lamp"]);
  draw(world, 4, ["lantern"]);
  draw(world, 5, ["lantern"]);
  for (const asset of ["anvil", "oil-lamp"]) decide(world, asset, 1, "approved");
  decide(world, "lantern", 5, "approved");
  decide(world, "lantern", 1, "redo", "rounder");
  return world;
}

export function storeWithNothingReplaced(): World {
  const world = makeWorld();
  draw(world, 1, ["lantern", "anvil", "kettle"]);
  decide(world, "lantern", 1, "approved");
  return world;
}
