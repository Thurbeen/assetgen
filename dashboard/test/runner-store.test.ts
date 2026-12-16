import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import type { Config } from "../src/config.ts";
import { currentViews } from "../src/review.ts";

test("the views a runner recorded as stage outputs are the asset's current views", () => {
  const store = mkdtempSync(join(tmpdir(), "runner-store-"));
  const outputs = {
    concept: { "concept/r1/concept.png": "sha-front" },
    views: { "views/r1/concept_left.png": "sha-left" },
  };
  for (const file of [...Object.keys(outputs.concept), ...Object.keys(outputs.views)]) {
    mkdirSync(join(store, "scout", dirname(file)), { recursive: true });
    writeFileSync(join(store, "scout", file), "");
  }
  writeFileSync(
    join(store, "scout", "manifest.json"),
    JSON.stringify({
      rounds: { r1: { stages: { concept: { outputs: outputs.concept }, views: { outputs: outputs.views } } } },
    }),
  );

  assert.deepEqual(currentViews({ store } as Config, "scout", "r1", ["front", "left"]), {
    front: { round: "r1", path: "scout/concept/r1/concept.png", sha: "sha-front" },
    left: { round: "r1", path: "scout/views/r1/concept_left.png", sha: "sha-left" },
  });
});
