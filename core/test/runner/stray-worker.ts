import { spawn } from "node:child_process";
import { join } from "node:path";
import { addBatch, batch, cliStart, makeWorld, stage, started, tempDir, until, workerNotes } from "./support.ts";

const ending = process.argv[2];
if (ending === "argument") {
  const holder = spawn(
    process.execPath,
    ["-e", "setInterval(() => {}, 1000)", "--", `--profile=${tempDir("argument")}`],
    {
      cwd: "/",
      stdio: "ignore",
    },
  );
  process.stdout.write(`${holder.pid}\n`);
  throw new Error("a test failed while a process named its folder in an argument");
}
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
