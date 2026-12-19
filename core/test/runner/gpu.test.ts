import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { test } from "node:test";
import type { RunReport } from "../../src/runner/runner.ts";
import {
  addBatch,
  batch,
  cliJson,
  cliStart,
  fakeWorker,
  makeWorld,
  stage,
  started,
  workerNotes,
  type World,
} from "./support.ts";

function gpuBatch(world: World, name: string, assets: string[], minVramMib: number, sleepMs = 200) {
  return batch(world, name, assets, [stage("shape", { params: { sleep_ms: sleepMs } })], {
    workers: { fake: fakeWorker(world, minVramMib) },
  });
}

async function runTogether(minVramMib: number, sleepMs?: number): Promise<{ start: number; end: number }[]> {
  const lock = `assetsmith-test-shared-${process.pid}-${minVramMib}`;
  const worlds = [makeWorld({ gpuLock: lock }), makeWorld({ gpuLock: lock })];
  for (const world of worlds) addBatch(world, gpuBatch(world, "b1", ["anvil", "barrel"], minVramMib, sleepMs));
  const codes = await Promise.all(worlds.map((world) => cliStart(world, "run").exited));
  assert.deepEqual(codes, [0, 0]);
  return worlds.flatMap((world) => {
    const notes = workerNotes(world);
    return notes
      .filter((n) => n.event === "start")
      .map((s) => ({
        start: s.at,
        end: notes.find((n) => n.event === "end" && n.job_key === s.job_key && n.pid === s.pid)?.at ?? Number.NaN,
      }));
  });
}

const overlaps = (spans: { start: number; end: number }[]) =>
  spans.filter((a) => spans.some((b) => a !== b && a.start < b.end && b.start < a.end)).length;

test("two runners never run their GPU jobs at the same time", async () => {
  const spans = await runTogether(6000);
  assert.equal(spans.length, 4);
  assert.equal(overlaps(spans), 0);
});

test("jobs that need no GPU do overlap across runners", async () => {
  const longEnoughToOverlapOnABusyMachine = 1500;
  const spans = await runTogether(0, longEnoughToOverlapOnABusyMachine);
  assert.equal(spans.length, 4);
  assert.ok(overlaps(spans) > 0);
});

test("a GPU job is not started while another process uses the GPU", () => {
  const world = makeWorld();
  writeFileSync(world.gpuUsers, "4242, python3, 3000\n");
  addBatch(world, gpuBatch(world, "b1", ["anvil"], 6000));
  const run = cliJson<RunReport>(world, "run");
  assert.deepEqual(started(world), []);
  assert.deepEqual(
    run.report.waiting.map((w) => w.reason),
    ["the GPU is in use by python3 (pid 4242, 3000 MiB)"],
  );
  assert.equal(run.code, 0);

  writeFileSync(world.gpuUsers, "2664, /usr/bin/kwin_wayland, 51\n");
  assert.equal(cliJson<RunReport>(world, "run").report.ran, 1);
});
