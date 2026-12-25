import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { RunReport } from "../../src/runner/runner.ts";
import { addBatch, cli, cliJson, readManifestJson, type World } from "../runner/support.ts";
import {
  enabled,
  instanceRecords,
  PRICE_PER_HOUR,
  rentalWorld,
  rentedBatch,
  rentedWorker,
  startProvider,
  writeSettings,
} from "./support.ts";

const shapeOf = (world: World, asset: string) => readManifestJson(world, asset).rounds["r1"]?.stages["shape"];

const filesUnder = (dir: string): string[] =>
  existsSync(dir) ? readdirSync(dir, { recursive: true, encoding: "utf8" }) : [];

type Moved = NonNullable<ReturnType<typeof instanceRecords>[number]["transfers"]>;

function assertMoved(transfers: Moved | undefined, expected: Omit<Moved, "seconds">) {
  const { seconds, ...counted }: Moved = transfers ?? { files: 0, bytes: 0, retries: 0 };
  assert.deepEqual(counted, expected);
  assert.ok((seconds ?? 0) > 0, "the seconds the files moved are kept");
}

test("a rented job's outputs come back from the instance with their sha256 and are adopted, and it is deleted after", async (t) => {
  const world = rentalWorld();
  const provider = await startProvider(t);
  writeSettings(world, enabled(provider));
  addBatch(world, rentedBatch("b1", ["anvil", "barrel"]));

  const run = cliJson<RunReport>(world, "run");

  assert.equal(run.code, 0, run.stderr + JSON.stringify(run.report));
  for (const asset of ["anvil", "barrel"]) {
    const shape = shapeOf(world, asset);
    assert.equal(shape?.state, "checked");
    const bytes = readFileSync(join(world.store, asset, "shape", "r1", "made.txt"));
    assert.equal(bytes.toString(), `shape of ${asset} on a rented GPU`);
    assert.equal(shape?.outputs["shape/r1/made.txt"], createHash("sha256").update(bytes).digest("hex"));
  }
  const state = await provider.state();
  assert.equal(state.transfers.length, 2);
  assert.deepEqual(state.pods, []);
  assert.equal(run.report.rentals[0]?.outcome, "drained");
  const [record] = instanceRecords(world);
  assertMoved(record?.transfers, { files: 2, bytes: 61, retries: 0 });
  assert.equal(cli(world, "verify").code, 0);
});

test("a transfer cut short is retried and only the whole file is adopted", async (t) => {
  const world = rentalWorld();
  const provider = await startProvider(t, { cut_transfers: 2 });
  writeSettings(world, enabled(provider));
  addBatch(world, rentedBatch("b1", ["anvil"]));

  const run = cliJson<RunReport>(world, "run");

  assert.equal(run.code, 0, run.stderr + JSON.stringify(run.report));
  assert.equal(shapeOf(world, "anvil")?.state, "checked");
  assert.equal(
    readFileSync(join(world.store, "anvil", "shape", "r1", "made.txt"), "utf8"),
    "shape of anvil on a rented GPU",
  );
  assert.deepEqual(
    (await provider.state()).transfers.map((transfer) => transfer.whole),
    [false, false, true],
  );
  assertMoved(instanceRecords(world)[0]?.transfers, { files: 1, bytes: 30, retries: 2 });
});

test("an output that never arrives whole fails the job, adopts nothing, and the instance is still deleted", async (t) => {
  const world = rentalWorld();
  const provider = await startProvider(t, { cut_transfers: 100 });
  writeSettings(world, enabled(provider));
  addBatch(world, rentedBatch("b1", ["anvil"]));

  const run = cliJson<RunReport>(world, "run");

  assert.equal(run.code, 1);
  assert.match(
    run.report.failed[0]?.error ?? "",
    /the output made\.txt did not come back whole from the machine after 3 transfers: it arrived as [0-9a-f]{64}/,
  );
  assert.equal(shapeOf(world, "anvil")?.state, "failed");
  assert.deepEqual(filesUnder(join(world.store, "anvil", "shape")), []);
  assert.deepEqual(filesUnder(join(world.store, "_pipeline", "jobs")), []);
  const state = await provider.state();
  assert.equal(state.transfers.length, 3);
  assert.deepEqual(state.pods, []);
  assertMoved(instanceRecords(world)[0]?.transfers, { files: 0, bytes: 0, retries: 2 });
  assert.equal(run.report.rentals[0]?.outcome, "drained");
});

test("the retries of a transfer the ceiling cuts short stay on the instance record", async (t) => {
  const world = rentalWorld();
  const provider = await startProvider(t, { cut_transfers: 100 });
  const secondsTheCeilingBuys = 5;
  const retryPauseLongerThanTheCeiling = 30_000;
  writeSettings(world, enabled(provider, { ceiling: (PRICE_PER_HOUR * secondsTheCeilingBuys) / 3600 }));
  addBatch(
    world,
    rentedBatch(
      "b1",
      ["anvil"],
      {},
      {
        workers: {
          gpu: rentedWorker({ startup_seconds: 0, seconds_per_job: 0, poll_ms: retryPauseLongerThanTheCeiling }),
        },
      },
    ),
  );

  const run = cliJson<RunReport>(world, "run");

  assert.equal(run.code, 1);
  assert.match(run.report.failed[0]?.error ?? "", /rentals\.ceiling .* was reached/);
  const [record] = instanceRecords(world);
  assert.equal(record?.ended, "budget");
  assertMoved(record?.transfers, { files: 0, bytes: 0, retries: 1 });
});
