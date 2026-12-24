import assert from "node:assert/strict";
import { statSync } from "node:fs";
import { test } from "node:test";
import type { RunReport } from "../src/runner/runner.ts";
import { instanceRecords } from "../test/rental/support.ts";
import { cli, cliJson } from "../test/runner/support.ts";
import { denseWorld, measurementOf, outputOf } from "./support.ts";

const MIB = 1 << 20;

test("full meshes of several hundred MB come home whole beside the reduced ones, and are never sent back up", async (t) => {
  const megabytes = 400;
  const { world } = await denseWorld(t, { standIn: ["--stand-in-mesh-mib", String(megabytes)] });
  cli(world, "resume", "--batch", "dense-1");

  const ran = cliJson<RunReport>(world, "run");

  assert.equal(ran.code, 0, ran.stderr + JSON.stringify(ran.report));
  for (const stage of ["trellis-2-seed-1", "direct3d-v3-seed-1"]) {
    assert.ok(statSync(outputOf(world, "lantern-0", stage, "full_mesh.glb")).size > megabytes * MIB);
    assert.ok(statSync(outputOf(world, "lantern-0", stage, "mesh.glb")).size < 4 * MIB);
    const measured = measurementOf(world, "lantern-0", stage);
    assert.equal(measured.mesh_triangles, 200_000);
    assert.equal(measured.full_mesh_triangles, Math.floor((megabytes * MIB) / 12));
  }
  const { bytes = 0, retries } = instanceRecords(world)[0]?.transfers ?? {};
  assert.equal(retries, 0);
  assert.ok(bytes > 2 * megabytes * MIB && bytes < (2 * megabytes + 20) * MIB, `${bytes} bytes were transferred`);
});
