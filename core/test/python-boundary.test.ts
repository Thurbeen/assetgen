import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { test } from "node:test";

const REPOSITORY = join(import.meta.dirname, "..", "..");
const WORKERS = "workers/";
const PYTHON_PIPELINE_UNTIL_UNIT_16 = ["src/assetsmith/", "tests/"];
const REPOSITORY_CHECKS = ["scripts/"];

test("every Python file lives under workers/, but for the Python pipeline that unit 16 removes and the repository's checks in scripts/", () => {
  const listed = spawnSync("git", ["ls-files", "--cached", "--others", "--exclude-standard", "*.py"], {
    cwd: REPOSITORY,
    encoding: "utf8",
  });
  assert.equal(listed.status, 0, listed.stderr);
  const outside = listed.stdout
    .split("\n")
    .filter(
      (path) =>
        path &&
        ![WORKERS, ...PYTHON_PIPELINE_UNTIL_UNIT_16, ...REPOSITORY_CHECKS].some((allowed) => path.startsWith(allowed)),
    );
  assert.deepEqual(outside, []);
});
