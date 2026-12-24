import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { tempDir } from "./support.ts";

const LONGEST_MS = 20_000;

test("a test that fails while its run still works does not hold its file open", () => {
  const file = join(tempDir("left-run"), "left-run.test.ts");
  const support = JSON.stringify(join(import.meta.dirname, "support.ts"));
  writeFileSync(
    file,
    `import { join } from "node:path";
import { test } from "node:test";
import { addBatch, batch, cliStart, makeWorld, stage, started, tempDir, until } from ${support};
test("fails beside its run", async () => {
  const world = makeWorld();
  const never = join(tempDir("never"), "go");
  addBatch(world, batch(world, "b1", ["anvil"], [stage("concept", { params: { hold_until_file: never } })]));
  cliStart(world, "run");
  await until(() => started(world).length === 1, "the job");
  throw new Error("this test fails");
});
`,
  );
  const { NODE_TEST_CONTEXT: _, ...env } = process.env;
  const done = spawnSync(process.execPath, ["--test", file], { encoding: "utf8", env, timeout: LONGEST_MS });
  assert.equal(done.error, undefined);
  assert.equal(done.status, 1);
  assert.match(done.stdout, /this test fails/);
});
