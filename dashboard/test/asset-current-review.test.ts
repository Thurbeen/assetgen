import assert from "node:assert/strict";
import { before, describe, test } from "node:test";
import { readReviews } from "../../core/src/runner/review-log.ts";
import { addBatch, batch, cli, stage } from "../../core/test/runner/support.ts";
import { CHAT, drawn, followNewest, keep, lineOf, modelled } from "./asset-current-support.ts";
import { answer, lines, shownIn, type Side } from "./command-support.ts";
import { made, manifestOf, regenerate } from "./regenerate-support.ts";

type Inbox = { waiting: { asset?: string; round?: string }[] };

describe("Review asks first for the version a person keeps, and for one version at a time", () => {
  let at: Side;
  const roundOf = (version: number) =>
    Object.entries(manifestOf(at).rounds).find(([, round]) => round.version === version)?.[0] ?? "";
  const asked = () =>
    answer<Inbox>(at, "status").waiting.flatMap(({ asset, round }) => (asset === "lantern" ? [round] : []));
  const states = () => lineOf(at).versions.map(({ state }) => state);
  const approve = (version: number) => {
    const shown = shownIn(answer(at, "sheet", "asset", "lantern"), "picture", roundOf(version));
    return lines(at, "review", "approve", "lantern", roundOf(version), "picture", ...shown, ...CHAT);
  };

  before(() => {
    at = made(["lantern"], [stage("picture", { gate: "owner", params: drawn })]);
    for (const comment of ["second", "third", "fourth"]) regenerate(at, "lantern", "--comment", comment, "--new-seed");
  });

  test("with nothing kept, only the newest version asks", () => {
    assert.deepEqual(asked(), [roundOf(4)]);
    assert.deepEqual(states(), ["replaced by Version 4", "replaced by Version 4", "replaced by Version 4", "checked"]);
  });

  test("a kept version that waits asks, and the newest is asked after it", () => {
    const { state } = keep(at, 2);
    assert.equal(state, "checked", "the answer says the state it has once it is kept");
    assert.deepEqual(asked(), [roundOf(2)]);
    assert.deepEqual(states(), [
      "replaced by Version 4",
      "checked",
      "replaced by Version 4",
      "asked after Version 2, which you keep",
    ]);
  });

  test("once it is no longer kept, it is replaced again, and no review was written", () => {
    followNewest(at);
    assert.deepEqual([asked(), states()[1]], [[roundOf(4)], "replaced by Version 4"]);
    assert.ok(states().every((state) => state !== "approved"));
  });

  test("a version that is not asked for can still be decided, and the kept one still waits", () => {
    keep(at, 2);
    assert.match(approve(4), /approved/);
    assert.deepEqual([asked(), states()[3], lineOf(at).current], [[roundOf(2)], "approved", 2]);
  });

  test("once the kept version is decided, the newest one asks", () => {
    regenerate(at, "lantern", "--comment", "fifth", "--new-seed");
    assert.deepEqual(asked(), [roundOf(2)]);
    approve(2);
    assert.deepEqual([asked(), lineOf(at).current], [[roundOf(5)], 2]);
  });
});

test("approve --all lists what status says waits, also for an asset with a kept version", () => {
  const concept = stage("picture", { gate: "owner", params: drawn });
  const model = stage("shape", { needs: ["picture"], gate: "owner", params: modelled, placement: "cpu" });
  const at = made(["lantern", "anvil"], [concept, model]);
  answer(at, "asset", "go-on", "lantern", "anvil", "--words", "go on", ...CHAT);
  answer(at, "batch", "run", "--all");
  regenerate(at, "lantern", "--comment", "another", "--new-seed");
  const listed = () =>
    answer<{ approves: { asset: string; round: string; stage: string }[] }>(at, "approve", "--all", "--dry-run")
      .approves.map(({ asset, round, stage: step }) => [asset, round, step].join("/"))
      .toSorted();
  const waiting = () =>
    answer<{ waiting: { asset: string; round: string; stage: string }[] }>(at, "status")
      .waiting.map(({ asset, round, stage: step }) => [asset, round, step].join("/"))
      .toSorted();
  const withNothingKept = waiting();
  assert.deepEqual(listed(), withNothingKept);
  keep(at, 1);
  assert.notDeepEqual(waiting(), withNothingKept);
  assert.deepEqual(listed(), waiting());
});

describe("a kept version whose picture and model wait beside a newer version with both", () => {
  const concept = stage("picture", { gate: "owner", params: drawn });
  const model = stage("shape", { gate: "owner", params: modelled, placement: "cpu" });
  type Step = { round: string; stage: string };
  const bothTwice = (first = [concept, model]) => {
    const at = made(["lantern"], first);
    const again = [concept, model].map((step) => ({ ...step, params: { ...step.params, seed: 2 } }));
    const queued = batch(at.world, "second", ["lantern"], again, { round: "r2" });
    assert.equal(addBatch(at.world, queued).code, 0);
    assert.equal(cli(at.world, "run", "--batch", "second").code, 0);
    keep(at, 1);
    return at;
  };

  test("the list names the picture that the approval of the newer model settles", () => {
    const at = bothTwice([concept]);
    const { approves } = answer<{ approves: (Step & { settles?: Step[] })[] }>(
      at,
      "approve",
      "--kind",
      "model",
      "--dry-run",
    );
    const settled = approves.flatMap(({ settles = [] }) => settles.map(({ round }) => round)).toSorted();
    assert.deepEqual(settled, ["r1", "r2"]);
  });

  test("a redo of the picture is recorded on the version that is asked", () => {
    const at = bothTwice();
    const [asked] = answer<Inbox>(at, "status").waiting;
    assert.equal(asked?.round, "r1");
    const shown = shownIn(answer(at, "sheet", "asset", "lantern"), "picture", "r1");
    lines(at, "review", "redo", "lantern", "--what", "picture", ...shown, "--comment", "rounder", ...CHAT);
    assert.deepEqual(
      readReviews(at.world.store).map(({ round, stage: step, decision }) => [round, step, decision]),
      [["r1", "picture", "redo"]],
    );
  });
});
