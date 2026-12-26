import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { addBatch, batch, cli, fakeWorker, makeWorld, stage, tempDir } from "../../core/test/runner/support.ts";
import { pipelineSavedByAnEarlierRelease } from "../../core/test/saved-pipeline.ts";
import type { Side } from "./command-support.ts";

const drawn = { params: { files: ["a.png"] } };

export function storeWithASavedPipeline(): Side & { empty: string; saved: string } {
  const world = makeWorld();
  const rental = {
    image: "example/fake:1",
    gpu_type: "NVIDIA A40",
    port: 8188,
    startup_seconds: 60,
    seconds_per_job: 30,
  };
  const workers = { fake: { ...fakeWorker(world), rental } };
  const add = (name: string, assets: string[], stages: ReturnType<typeof stage>[]) => {
    const { code, stderr } = addBatch(world, batch(world, name, assets, stages, { workers }));
    if (code !== 0) throw new Error(stderr);
  };
  add(
    "lamps-1",
    ["lantern", "oil-lamp"],
    [
      stage("concept", { gate: "owner", label: "Night drawing", ...drawn }),
      stage("shape", { needs: ["concept"], params: { files: ["model.glb"] } }),
    ],
  );
  add("tools-1", ["anvil"], [stage("weld", drawn), stage("engrave", { needs: ["weld"], ...drawn })]);
  cli(world, "run");
  const { placement: _leftOut, ...unplaced } = stage("shape");
  add("tools-2", ["bellows"], [unplaced]);
  const saved = pipelineSavedByAnEarlierRelease(world.store);
  const empty = makeWorld().store;
  const config = join(tempDir("dashboard-old-pipeline"), "dashboard.json");
  mkdirSync(dirname(config), { recursive: true });
  writeFileSync(
    config,
    JSON.stringify({
      projects: [
        { id: "demo", name: "Demo", store: world.store },
        { id: "empty", name: "Empty", store: empty },
      ],
    }),
  );
  return { world, config, empty, saved };
}
