import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const RETOPO = join(import.meta.dirname, "..", "..", "workers", "quadwild", "retopo.sh");

function engineSees(env: Record<string, string>, t: { after: (cleanup: () => void) => void }) {
  const root = mkdtempSync(join(tmpdir(), "assetsmith-quadwild-env-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const engine = join(root, "fake-engine");
  writeFileSync(engine, '#!/bin/sh\nfor a; do echo "$a"; done\n');
  chmodSync(engine, 0o755);
  mkdirSync(join(root, "folder"));
  const run = spawnSync("sh", [RETOPO, join(root, "folder"), "1"], {
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      ...Object.fromEntries(Object.entries(env).map(([k, v]) => [k, v.replace("ENGINE", engine)])),
    },
  });
  return run.stdout;
}

test("the engine and image come from the new variables, and from the old ones as a fallback", (t) => {
  assert.match(engineSees({ ASSETSMITH_CONTAINER: "ENGINE", ASSETSMITH_QUADWILD_IMAGE: "image-new" }, t), /image-new/);
  assert.match(engineSees({ ASSETGEN_CONTAINER: "ENGINE", ASSETGEN_QUADWILD_IMAGE: "image-old" }, t), /image-old/);
  assert.match(
    engineSees(
      { ASSETSMITH_CONTAINER: "ENGINE", ASSETSMITH_QUADWILD_IMAGE: "image-new", ASSETGEN_QUADWILD_IMAGE: "image-old" },
      t,
    ),
    /image-new/,
  );
});
