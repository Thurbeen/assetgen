import { join } from "node:path";
import { addBatch, batch, cliStart, makeWorld, stage, started, tempDir, until, workerNotes } from "./support.ts";

const ending = process.argv[2];
const world = makeWorld();
addBatch(
  world,
  batch(world, "b1", ["anvil"], [stage("shape", { params: { hold_until_file: join(tempDir("release"), "never") } })]),
);
cliStart(world, "run");
await until(() => started(world).length === 1, "the worker to start");
process.stdout.write(`${workerNotes(world)[0]?.pid}\n`);
if (ending === "failure") throw new Error("a test failed while its worker ran");
setInterval(() => {}, 1000);
