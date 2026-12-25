import assert from "node:assert/strict";
import { existsSync, readdirSync, statSync } from "node:fs";
import { test } from "node:test";
import type { RunReport } from "../src/runner/runner.ts";
import { instanceRecords } from "../test/rental/support.ts";
import { cli, cliJson } from "../test/runner/support.ts";
import { denseWorld, measurementOf, outputOf, recordOf } from "./support.ts";

const MIB = 1 << 20;
const JOB_KEY = /^[0-9a-f]{64}$/;

test("a piece leaves the machine's disk once its files are home, so a long list does not fill it", async (t) => {
  const { world, worker } = await denseWorld(t, { pictures: 5, models: "trellis-2" });
  cli(world, "resume", "--batch", "dense-1");

  const ran = cliJson<RunReport>(world, "run");

  assert.equal(ran.code, 0, ran.stderr + JSON.stringify(ran.report));
  assert.equal(ran.report.ran, 5);
  assert.deepEqual(
    readdirSync(worker.jobsDir).filter((name) => JOB_KEY.test(name)),
    [],
  );
});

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

test("a project can leave the full meshes on the machine: they are counted and refined there, and never travel", async (t) => {
  const megabytes = 100;
  const { world } = await denseWorld(t, {
    standIn: ["--stand-in-mesh-mib", String(megabytes)],
    project: { dense: { leave_full_mesh: true } },
  });
  cli(world, "resume", "--batch", "dense-1");

  const ran = cliJson<RunReport>(world, "run");

  assert.equal(ran.code, 0, ran.stderr + JSON.stringify(ran.report));
  for (const stage of ["trellis-2-seed-1", "direct3d-v3-seed-1"]) {
    assert.ok(!existsSync(outputOf(world, "lantern-0", stage, "full_mesh.glb")));
    const recorded = Object.keys(recordOf(world, "lantern-0", stage)?.outputs ?? {});
    assert.ok(
      recorded.some((file) => file.endsWith("/mesh.glb")),
      recorded.join(),
    );
    assert.ok(!recorded.some((file) => file.endsWith("full_mesh.glb")), recorded.join());
    assert.equal(measurementOf(world, "lantern-0", stage).full_mesh_triangles, Math.floor((megabytes * MIB) / 12));
  }
  const { bytes = 0 } = instanceRecords(world)[0]?.transfers ?? {};
  assert.ok(bytes > 0 && bytes < 20 * MIB, `${bytes} bytes were transferred`);
});
