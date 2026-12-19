import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { decodeRgb, pixelAt, type Pixels } from "../../src/image/pixels.ts";
import { addToQueue } from "../../src/runner/queue.ts";
import { runQueue } from "../../src/runner/runner.ts";
import type { Batch } from "../../src/runner/schema.ts";
import type { Colour } from "../../src/image/pixels.ts";
import { rimCircle as rimOfColour } from "../../src/stages/masks/badge.ts";
import { hexMask } from "../../src/stages/masks/hex.ts";
import { stepsReport } from "../../src/steps.ts";
import { batch, capture, idleGpu, makeWorld, readManifestJson, stage, type World } from "../runner/support.ts";
import { BADGE_BLUE, BADGE_CENTRE, BADGE_SIZE, TILE_GREEN, TILE_SIZE } from "./pictures.ts";

const HEX_BACKGROUND: Colour = [210, 210, 210];
const RADIUS_SHARE = 0.4;
const SET_BACKGROUND: Colour = [190, 190, 190];
const RIM = { red_over_blue: 40, darkest: 60, lightest: 200 };
const SET_RADIUS_SHARE = 0.45;
const PARAMS: Record<string, Record<string, unknown>> = {
  "hex-mask": { radius_share: RADIUS_SHARE, background: HEX_BACKGROUND },
  "badge-mask": { background: SET_BACKGROUND },
  "badge-scale": {
    background: SET_BACKGROUND,
    radius_share: SET_RADIUS_SHARE,
    small_radius_share: 0.4,
    rim: RIM,
  },
};
const rimCircle = (image: Pixels) => rimOfColour(image, RIM);

const PICTURE_WORKER = join(import.meta.dirname, "picture-worker.ts");

const inProcess = (name: string): Batch["workers"][string] => ({
  transport: { kind: "in-process", stage: name },
  tool: { name, version: "1.0.0" },
  image: null,
  variants: { default: { min_vram_mib: 0 } },
});

async function runSteps(
  pictures: Record<string, string>,
  steps: string[],
): Promise<{ world: World; failed: string[] }> {
  const world = makeWorld();
  const assets = Object.entries(pictures).map(([id, picture]) => ({
    id,
    kind: "prop",
    params: { concept: { picture } },
  }));
  const stages = [
    stage("concept", { worker: "pictures" }),
    ...steps.map((step, index) =>
      stage(step, {
        worker: step,
        params: PARAMS[step] ?? {},
        needs: [index === 0 ? "concept" : (steps[index - 1] as string)],
      }),
    ),
  ];
  const workers = {
    pictures: {
      transport: {
        kind: "subprocess" as const,
        argv: [process.execPath, PICTURE_WORKER],
      },
      tool: { name: "pictures", version: "1.0.0" },
      image: null,
      variants: { default: { min_vram_mib: 0 } },
    },
    ...Object.fromEntries(steps.map((step) => [step, inProcess(step)])),
  };
  addToQueue(world.store, batch(world, "b1", assets, stages, { workers }));
  const report = await runQueue({
    store: world.store,
    publish: capture().publish,
    gpu: idleGpu,
    gpuLock: world.env.ASSETSMITH_GPU_LOCK ?? "",
    commit: "testcommit",
  });
  return {
    world,
    failed: report.failed.map((failure) => `${failure.asset}/${failure.stage}: ${failure.error}`),
  };
}

const recordOf = (world: World, asset: string, step: string) =>
  readManifestJson(world, asset).rounds.r1?.stages[step] as unknown as {
    outputs: Record<string, string>;
    metrics: Record<string, unknown>;
  };

const pictureOf = (world: World, asset: string, step: string): Pixels =>
  decodeRgb(readFileSync(join(world.store, asset, step, "r1", "concept.png")), `${asset}/${step}`);

const HEXAGON_RADIUS = RADIUS_SHARE * TILE_SIZE;
const HEXAGON_AREA = ((3 * Math.sqrt(3)) / 2) * HEXAGON_RADIUS ** 2;

test("the hexagon mask keeps a tile inside a pointy hexagon and paints the rest the light grey", async () => {
  const { world, failed } = await runSteps({ crate: "tile" }, ["hex-mask"]);
  assert.deepEqual(failed, []);
  const masked = pictureOf(world, "crate", "hex-mask");
  const centre = TILE_SIZE / 2;
  assert.deepEqual(pixelAt(masked, centre, centre), TILE_GREEN);
  assert.deepEqual(pixelAt(masked, centre, 14), TILE_GREEN, "under the top corner");
  assert.deepEqual(pixelAt(masked, 48, centre), TILE_GREEN, "inside the right edge");
  for (const [x, y] of [
    [0, 0],
    [TILE_SIZE - 1, 0],
    [centre, 2],
    [58, centre],
    [12, 12],
  ] as const)
    assert.deepEqual(pixelAt(masked, x, y), HEX_BACKGROUND, `${x},${y} is outside`);
  const kept = hexMask(TILE_SIZE, RADIUS_SHARE).data.reduce((sum, value) => sum + value, 0) / 255;
  assert.ok(
    Math.abs(kept - HEXAGON_AREA) < HEXAGON_AREA * 0.02,
    `the mask keeps ${kept} pixels, the hexagon holds ${HEXAGON_AREA}`,
  );
  assert.deepEqual(recordOf(world, "crate", "hex-mask").metrics, {
    changed: true,
  });
});

const PILLOW_13_HEX_MASK_16 = [
  0, 0, 0, 0, 0, 1, 3, 0, 0, 3, 1, 0, 0, 0, 0, 0, 0, 0, 0, 1, 4, 0, 0, 66, 48, 0, 0, 4, 1, 0, 0, 0, 0, 0, 3, 0, 0, 26,
  158, 255, 253, 131, 22, 0, 0, 3, 0, 0, 0, 1, 0, 6, 124, 233, 255, 253, 255, 255, 228, 98, 5, 0, 1, 0, 2, 1, 69, 212,
  255, 255, 251, 255, 255, 251, 255, 255, 200, 65, 1, 2, 3, 0, 200, 255, 249, 254, 255, 255, 255, 255, 254, 249, 255,
  201, 0, 3, 3, 0, 188, 253, 252, 255, 255, 255, 255, 255, 255, 252, 253, 188, 0, 3, 3, 0, 190, 255, 252, 255, 255, 255,
  255, 255, 255, 252, 255, 190, 0, 3, 3, 0, 190, 255, 252, 255, 255, 255, 255, 255, 255, 252, 255, 190, 0, 3, 3, 0, 188,
  253, 252, 255, 255, 255, 255, 255, 255, 252, 253, 188, 0, 3, 3, 0, 201, 255, 249, 254, 255, 255, 255, 255, 254, 249,
  255, 200, 0, 3, 2, 1, 65, 200, 255, 255, 251, 255, 255, 251, 255, 255, 212, 69, 1, 2, 0, 1, 0, 5, 98, 228, 255, 255,
  253, 255, 233, 124, 6, 0, 1, 0, 0, 0, 3, 0, 0, 22, 131, 253, 255, 158, 26, 0, 0, 3, 0, 0, 0, 0, 0, 1, 4, 0, 0, 48, 66,
  0, 0, 4, 1, 0, 0, 0, 0, 0, 0, 0, 0, 1, 3, 0, 0, 3, 1, 0, 0, 0, 0, 0,
];
const EDGE_LEVELS_APART = 32;

test("the hexagon mask is the one Pillow draws for the same polygon, but for the shade of its edge pixels", () => {
  const ours = hexMask(16, RADIUS_SHARE).data;
  const apart = PILLOW_13_HEX_MASK_16.map((value, pixel) => Math.abs(value - (ours[pixel] as number)));
  assert.ok(
    Math.max(...apart) <= EDGE_LEVELS_APART,
    `the masks are ${Math.max(...apart)} levels apart at their worst pixel`,
  );
  assert.ok(apart.filter((levels) => levels > 4).length <= 24, "more than the edge pixels differ");
});

test("the hexagon mask refuses a picture that is not square, and its step keeps the error as its log", async () => {
  const { world, failed } = await runSteps({ crate: "wide-tile" }, ["hex-mask"]);
  assert.match(failed[0] ?? "", /crate\/hex-mask: the hexagon mask wants a square image and was given 64x32/);
  const step = stepsReport(world.store)
    .assets.find((asset) => asset.id === "crate")
    ?.runs[0]?.steps.find((candidate) => candidate.id === "hex-mask");
  assert.equal(step?.state, "failed");
  assert.match(step?.log ?? "", /wants a square image/);
});

test("the badge mask moves a badge drawn on another background onto the set light grey", async () => {
  const { world, failed } = await runSteps({ sword: "badge-on-green", shield: "badge-on-set-grey" }, ["badge-mask"]);
  assert.deepEqual(failed, []);
  const masked = pictureOf(world, "sword", "badge-mask");
  for (const [x, y] of [
    [3, 3],
    [BADGE_SIZE - 4, 3],
    [3, BADGE_SIZE - 4],
    [BADGE_SIZE - 4, BADGE_SIZE - 4],
    [BADGE_CENTRE.x, 90],
  ] as const)
    assert.deepEqual(pixelAt(masked, x, y), SET_BACKGROUND, `${x},${y}`);
  assert.deepEqual(pixelAt(masked, BADGE_CENTRE.x, BADGE_CENTRE.y), BADGE_BLUE);
  const sword = recordOf(world, "sword", "badge-mask");
  assert.equal(sword.metrics.changed, true);
  const circle = sword.metrics.circle as {
    x: number;
    y: number;
    radius: number;
  };
  assert.ok(
    Math.abs(circle.x - BADGE_CENTRE.x) <= 1 &&
      Math.abs(circle.y - BADGE_CENTRE.y) <= 1 &&
      Math.abs(circle.radius - 30) <= 1,
    JSON.stringify(circle),
  );

  const shield = recordOf(world, "shield", "badge-mask");
  assert.deepEqual(shield.metrics, {
    changed: false,
    why: "the corners already have the set background",
  });
  assert.equal(
    shield.outputs["badge-mask/r1/concept.png"],
    recordOf(world, "shield", "concept").outputs["concept/r1/concept.png"],
  );
});

const SET_RADIUS = SET_RADIUS_SHARE * BADGE_SIZE;

test("the badge scale grows a small badge to the set radius and leaves a large one alone", async () => {
  const { world, failed } = await runSteps({ sword: "badge-on-set-grey", hero: "large-badge-on-set-grey" }, [
    "badge-scale",
  ]);
  assert.deepEqual(failed, []);
  const rim = rimCircle(pictureOf(world, "sword", "badge-scale"));
  assert.ok(rim, "the scaled badge has a rim");
  assert.ok(Math.abs(rim.radius - SET_RADIUS) <= 1.5, `the rim radius is ${rim.radius}, the set radius ${SET_RADIUS}`);
  assert.ok(
    Math.abs(rim.x - BADGE_SIZE / 2) <= 1 && Math.abs(rim.y - BADGE_SIZE / 2) <= 1,
    `the badge is centred on ${rim.x},${rim.y}`,
  );
  assert.deepEqual(pixelAt(pictureOf(world, "sword", "badge-scale"), 1, 1), SET_BACKGROUND);
  assert.equal(recordOf(world, "sword", "badge-scale").metrics.changed, true);

  const kept = recordOf(world, "hero", "badge-scale");
  assert.equal(kept.metrics.changed, false);
  assert.equal(
    kept.outputs["badge-scale/r1/concept.png"],
    recordOf(world, "hero", "concept").outputs["concept/r1/concept.png"],
  );
});

test("the badge steps chain: mask, then scale", async () => {
  const { world, failed } = await runSteps({ sword: "badge-on-green" }, ["badge-mask", "badge-scale"]);
  assert.deepEqual(failed, []);
  const rim = rimCircle(pictureOf(world, "sword", "badge-scale"));
  assert.ok(rim && Math.abs(rim.radius - SET_RADIUS) <= 1.5, JSON.stringify(rim));
});

test("a mask stage with no background in its params fails and names the field", async () => {
  delete (PARAMS["badge-mask"] as Record<string, unknown>).background;
  const { failed } = await runSteps({ sword: "badge-on-green" }, ["badge-mask"]);
  assert.match(failed[0] ?? "", /sword\/badge-mask: .*background/);
});
