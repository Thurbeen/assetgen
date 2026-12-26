import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { readReviews } from "../src/runner/review-log.ts";
import { recordReview, type ReviewRequest } from "../src/runner/reviews.ts";
import { addBatch, batch, cli, makeWorld, stage } from "./runner/support.ts";

process.env.XDG_CACHE_HOME = mkdtempSync(join(tmpdir(), "recorded-once-"));

function drawnStore() {
  const world = makeWorld();
  const drawn = (name: string) => stage(name, { gate: "owner", params: { files: ["one.png"] } });
  const { code, stderr } = addBatch(world, batch(world, "b1", ["lantern"], [drawn("concept"), drawn("final")]));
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

test("the same approval is recorded again when something was asked again or ended badly since", () => {
  type Change = (store: string) => void;
  const endedOn =
    (state: string, times: object): Change =>
    (store) => {
      const path = join(store, "lantern", "manifest.json");
      const manifest = JSON.parse(readFileSync(path, "utf8"));
      Object.assign(manifest.rounds.r1.stages.final, { state, ...times });
      writeFileSync(path, JSON.stringify(manifest));
    };
  const ran = (nth: number) => ({ run: { started_at: minute(0).toISOString(), ended_at: minute(nth).toISOString() } });
  const redoOfTheFinal: Change = (store) =>
    recordReview(store, decided({ stage: "final", decision: "redo", comment: "taller" }), minute(2));
  const changes: [string, Change, number][] = [
    ["nothing", () => {}, 1],
    ["another step approved", (store) => recordReview(store, decided({ stage: "final" }), minute(2)), 1],
    ["a redo of another step", redoOfTheFinal, 2],
    ["another step failed since", endedOn("failed", ran(3)), 2],
    ["another step stopped since", endedOn("stopped", { stop: { at: minute(3).toISOString(), reason: "slow" } }), 2],
    ["the check of another step did not pass since", endedOn("produced", ran(3)), 2],
    ["another step had failed before", endedOn("failed", ran(0)), 1],
    ["another step went well since", endedOn("checked", ran(3)), 1],
  ];
  const approvals = changes.map(([what, change]) => {
    const store = drawnStore();
    recordReview(store, decided(), minute(1));
    change(store);
    recordReview(store, decided(), minute(4));
    return [what, readReviews(store).filter(({ stage }) => stage === "concept").length];
  });
  assert.deepEqual(
    approvals,
    changes.map(([what, , entries]) => [what, entries]),
  );
});

test("the same pick is recorded once, also when another step failed since", () => {
  const store = drawnStore();
  const pick = (nth: number) =>
    recordReview(store, decided({ comment: "picked design 1" }), minute(nth), { choosesOne: true });
  pick(1);
  const path = join(store, "lantern", "manifest.json");
  const manifest = JSON.parse(readFileSync(path, "utf8"));
  Object.assign(manifest.rounds.r1.stages.final, {
    state: "stopped",
    stop: { at: minute(2).toISOString(), reason: "slow" },
  });
  writeFileSync(path, JSON.stringify(manifest));
  pick(3);
  assert.equal(readReviews(store).length, 1);
});
