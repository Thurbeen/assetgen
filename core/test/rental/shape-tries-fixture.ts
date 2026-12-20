import { createHash } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { batchBTemplate } from "../../src/shape-tries.ts";
import { cube, type Point, writeGlb, writePng } from "../mesh/shapes.ts";
import { addBatch, fakeWorker, tempDir, type World } from "../runner/support.ts";

const SIDES = ["", "-back", "-left", "-right"];
const TALL = { width: 1, height: 3 };

const sha256 = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");

function writeTallCutouts(world: World): Record<string, { file: string; sha256: string }> {
  const folder = join(world.store, "scout", "cutout", "r1");
  mkdirSync(folder, { recursive: true });
  const size = 96;
  const half = (size * TALL.width) / TALL.height / 2;
  return Object.fromEntries(
    SIDES.map((side) => {
      const path = writePng(folder, `seed-2${side}.cutout`, size, size, (x) =>
        Math.abs(x + 0.5 - size / 2) < half ? [200, 120, 40, 255] : [0, 0, 0, 0],
      );
      const name = `seed-2${side}.cutout.png`;
      return [`cutout/${name}`, { file: `cutout/r1/${name}`, sha256: sha256(readFileSync(path)) }];
    }),
  );
}

export async function writeTries(): Promise<Record<string, string>> {
  const folder = tempDir("tries");
  const boxes: Point[] = [
    [1, 1, 1],
    [TALL.width, TALL.height, TALL.width],
    [3, 1, 1],
  ];
  const tries = await Promise.all(
    boxes.map((scale, index) => writeGlb(folder, `try-${index + 1}`, [cube()], { scale })),
  );
  return Object.fromEntries(tries.map((path, index) => [`try-${index + 1}.glb`, path]));
}

export async function queueShapeTries(
  world: World,
  name = "b-scout",
  tries?: Record<string, string>,
): Promise<Record<string, string>> {
  const cutouts = writeTallCutouts(world);
  const copied = tries ?? (await writeTries());
  const template = batchBTemplate({
    name,
    project: "Tabletop",
    round: "r1",
    tries: 3,
    shape: fakeWorker(world),
    texture: fakeWorker(world),
  });
  const queued = addBatch(world, {
    ...template,
    stages: template.stages.map((stage) => ({ ...stage, placement: "local" })),
    assets: [
      {
        id: "scout",
        kind: "meeple",
        params: { shape: { copies: copied } },
        inputs: { shape: cutouts, winner: cutouts, texture: cutouts },
      },
    ],
  });
  if (queued.code !== 0) throw new Error(queued.stderr);
  return copied;
}
