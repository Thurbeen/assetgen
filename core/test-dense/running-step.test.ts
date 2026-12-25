import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { type Step, stepsReport } from "../src/steps.ts";
import { cli, cliStart, type World } from "../test/runner/support.ts";
import { changeRental, denseWorld, recordOf } from "./support.ts";

const stepOf = (world: World): Step | undefined =>
  stepsReport(world.store)
    .assets.flatMap(({ runs }) => runs.flatMap(({ steps }) => steps))
    .find(({ stage }) => stage === "trellis-2-seed-1");

async function progressThat(world: World, matches: (progress: NonNullable<Step["progress"]>) => boolean) {
  const seen = new Set<string>();
  for (const giveUpAt = Date.now() + 20_000; Date.now() < giveUpAt; await sleep(20)) {
    const progress = stepOf(world)?.progress;
    if (progress && matches(progress)) return progress;
    seen.add(JSON.stringify(progress));
  }
  throw new Error(`never shown; seen: ${[...seen].join(" ")}`);
}

test("a job that hangs says at which step and since when, and its step and log are kept when it is cut off", async (t) => {
  const { world, provider } = await denseWorld(t, {
    models: "trellis-2",
    standIn: ["--stand-in-fault", "texture=stall"],
  });
  changeRental(world, { max_job_seconds: 8 });
  cli(world, "resume", "--batch", "dense-1");
  const running = cliStart(world, "run");

  const hung = await progressThat(world, ({ message }) => message === "drawing on the machine: texture");
  assert.ok(Date.parse(hung.last_sign_at ?? "") <= Date.now(), hung.last_sign_at);
  await sleep(2000);
  assert.equal(stepOf(world)?.progress?.last_sign_at, hung.last_sign_at);

  await running.exited;
  const record = recordOf(world, "lantern-0", "trellis-2-seed-1");
  assert.equal(record?.state, "failed");
  assert.match(
    record?.error ?? "",
    /did not end within 8 s.*drawing on the machine: texture.*last sign of life \d+ s before/,
  );
  assert.match(stepOf(world)?.log ?? "", /got prompt/);
  assert.deepEqual((await provider.state()).pods, []);
});

test("a step that draws shows how far it is", async (t) => {
  const { world } = await denseWorld(t, { models: "trellis-2", standIn: ["--stand-in-fault", "shape=slow"] });
  cli(world, "resume", "--batch", "dense-1");
  const running = cliStart(world, "run");

  const early = await progressThat(world, ({ message, step }) => /: shape$/.test(message ?? "") && (step ?? 0) >= 1);
  assert.equal(early.total, 12);
  await progressThat(world, ({ message, step }) => /: shape$/.test(message ?? "") && (step ?? 0) > (early.step ?? 0));

  assert.equal(await running.exited, 0);
});
