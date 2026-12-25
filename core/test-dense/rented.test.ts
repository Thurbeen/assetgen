import assert from "node:assert/strict";
import { test } from "node:test";
import type { RunReport } from "../src/runner/runner.ts";
import { creations, instanceRecords } from "../test/rental/support.ts";
import { cli, cliJson } from "../test/runner/support.ts";
import { denseWorld, measurementOf, recordOf } from "./support.ts";

test("a held batch runs only once released, on one machine that is deleted, and keeps both models' meshes apart", async (t) => {
  const { world, provider } = await denseWorld(t, { pictures: 2, seeds: "1,2" });
  cliJson<RunReport>(world, "run");
  assert.equal(creations(await provider.state()).length, 0);

  assert.equal(cli(world, "resume", "--batch", "dense-1").code, 0);
  const ran = cliJson<RunReport>(world, "run");

  assert.equal(ran.code, 0, ran.stderr + JSON.stringify(ran.report));
  const state = await provider.state();
  assert.equal(creations(state).length, 1);
  assert.deepEqual(state.pods, []);
  assert.deepEqual([instanceRecords(world)[0]?.ended, instanceRecords(world)[0]?.jobs], ["drained", 8]);
  assert.equal(state.created[0]?.["env"], undefined);
  for (const asset of ["lantern-0", "lantern-1"])
    for (const seed of [1, 2]) {
      const [first, second] = [`trellis-2-seed-${seed}`, `direct3d-v3-seed-${seed}`];
      const trellis = recordOf(world, asset, first);
      const refined = recordOf(world, asset, second);
      assert.deepEqual(
        Object.keys(trellis?.outputs ?? {}),
        [
          "base_color.png",
          "coarse.glb",
          "full_mesh.glb",
          "measurement.json",
          "mesh.glb",
          "metallic.png",
          "relief.png",
          "roughness.png",
        ].map((file) => `${first}/dense-1/${file}`),
      );
      assert.deepEqual(
        Object.keys(refined?.outputs ?? {}),
        ["full_mesh.glb", "measurement.json", "mesh.glb", "normal_map.png"].map((file) => `${second}/dense-1/${file}`),
      );
      assert.deepEqual(Object.keys(refined?.inputs ?? {}).sort(), ["picture.png", `${first}/coarse.glb`]);
      assert.equal(refined?.state, "checked");
      assert.equal(refined?.provenance.seed, seed);
      assert.match(String(refined?.provenance.model_revision), /^stand-in\/Comfy-Org\/Direct3D-v3@[0-9a-f]{40}$/);
      assert.deepEqual(
        [refined?.params.repository, refined?.params.resolution, refined?.params.licence],
        ["Comfy-Org/Direct3D-v3", 1536, "MIT; its DINOv3 image encoder: DINOv3 License"],
      );
    }
  const measured = measurementOf(world, "lantern-0", "direct3d-v3-seed-1");
  assert.deepEqual([measured.full_mesh_triangles, measured.mesh_triangles, measured.resolution], [1000, 1000, 1536]);
  assert.deepEqual(Object.keys(measured.sampling_seconds), ["refine_512", "refine_1024", "refine_1536"]);
  assert.equal(measured.sampling_seconds.refine_512.length, 15);
  assert.equal(typeof measured.seconds.decode, "number");
  assert.equal(typeof measured.peak_gpu_memory_mib, "number");
});

test("a batch with the first model alone finishes every job, and waits for nothing of the second", async (t) => {
  const { world, provider } = await denseWorld(t, { pictures: 2, models: "trellis-2" });
  cli(world, "resume", "--batch", "dense-1");

  const ran = cliJson<RunReport>(world, "run");

  assert.equal(ran.code, 0, ran.stderr + JSON.stringify(ran.report));
  assert.deepEqual([instanceRecords(world)[0]?.ended, instanceRecords(world)[0]?.jobs], ["drained", 2]);
  assert.deepEqual((await provider.state()).pods, []);
  for (const asset of ["lantern-0", "lantern-1"]) {
    assert.equal(recordOf(world, asset, "trellis-2-seed-1")?.state, "checked");
    assert.equal(recordOf(world, asset, "direct3d-v3-seed-1"), undefined);
  }
});
