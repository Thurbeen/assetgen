import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { readReviews } from "../src/runner/review-log.ts";
import { recordReview, type ReviewRequest } from "../src/runner/reviews.ts";
import { addBatch, batch, cli, makeWorld, stage } from "./runner/support.ts";

process.env.XDG_CACHE_HOME = mkdtempSync(join(tmpdir(), "recorded-once-"));

function drawnStore() {
  const world = makeWorld();
  const picture = stage("concept", { gate: "owner", params: { files: ["one.png"] } });
  const { code, stderr } = addBatch(world, batch(world, "b1", ["lantern"], [picture]));
  assert.equal(code, 0, stderr);
  cli(world, "run");
  return world.store;
}
const decided = (more: Partial<ReviewRequest> = {}): ReviewRequest => ({
  asset: "lantern",
  round: "r1",
  stage: "concept",
  decision: "approved",
  comment: "",
  by: "owner",
  ...more,
});
const minute = (nth: number) => new Date(Date.UTC(2026, 10, 1, 10, nth));

test("the same approval or QA pass from two tabs is one entry, and the second tab gets the first one", () => {
  for (const decision of ["approved", "qa-passed"] as const) {
    const store = drawnStore();
    const first = recordReview(store, decided({ decision }), minute(1));
    const second = recordReview(store, decided({ decision }), minute(2));
    assert.deepEqual([readReviews(store).length, second.at], [1, first.at], decision);
  }
});

test("a decision that says something new, or comes after another one, is an entry of its own", () => {
  const store = drawnStore();
  const asked: Partial<ReviewRequest>[] = [
    {},
    { comment: "with the brass handle" },
    { by: "session abc" },
    { decision: "redo", comment: "taller" },
    { decision: "redo", comment: "taller" },
    {},
  ];
  for (const [nth, more] of asked.entries()) recordReview(store, decided(more), minute(nth));
  assert.equal(readReviews(store).length, asked.length);
});
