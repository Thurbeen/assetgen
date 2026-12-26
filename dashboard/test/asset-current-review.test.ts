import assert from "node:assert/strict";
import { before, describe, test } from "node:test";
import { stage } from "../../core/test/runner/support.ts";
import { CHAT, drawn, followNewest, keep, lineOf } from "./asset-current-support.ts";
import { answer, lines, type Side } from "./command-support.ts";
import { made, manifestOf, regenerate } from "./regenerate-support.ts";

type Inbox = { waiting: { asset?: string; round?: string }[] };

describe("Review asks first for the version a person keeps, and for one version at a time", () => {
  let at: Side;
  const roundOf = (version: number) =>
    Object.entries(manifestOf(at).rounds).find(([, round]) => round.version === version)?.[0] ?? "";
  const asked = () =>
    answer<Inbox>(at, "status").waiting.flatMap(({ asset, round }) => (asset === "lantern" ? [round] : []));
  const states = () => lineOf(at).versions.map(({ state }) => state);
  const approve = (version: number) => lines(at, "review", "approve", "lantern", roundOf(version), "picture", ...CHAT);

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
