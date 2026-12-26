import assert from "node:assert/strict";
import { test } from "node:test";
import type { StageRecord } from "../src/documents.ts";
import { whatReviewAsks } from "../src/review-asks.ts";
import type { AssetVersion } from "../src/versions.ts";

type Made = { file: string; state?: StageRecord["state"]; stage?: string; kept?: Made };

const stepOf = (number: number, { file, state = "checked", stage = "concept" }: Made, kept: boolean) => ({
  stage,
  round: `r${number}`,
  version: number,
  kept,
  record: {
    state,
    job_key: "0".repeat(64),
    inputs: {},
    params: {},
    tool: { name: "fake", version: "1.0.0" },
    image: null,
    outputs: { [`${stage}/r${number}/${file}`]: "0".repeat(64) },
    metrics: {},
    provenance: { model_revision: null, tool_versions: {}, seed: null, assetgen_commit: "unknown" },
  } satisfies StageRecord,
});

const versionsMade = (...made: Made[]): AssetVersion[] =>
  made.map((each, index) => ({
    number: index + 1,
    at: "2026-01-01T00:00:00.000Z",
    steps: [stepOf(index + 1, each, false), ...(each.kept ? [stepOf(index, each.kept, true)] : [])],
    totals: { steps: 1, seconds: 0, cost: 0, without_seconds: 1, without_cost: 1 },
  }));

const waitingAt = (...waiting: { round: string; stage: string }[]) => ({ waiting, settled: [], approvedIn3d: [] });
const picture: Made = { file: "final.png" };
const model: Made = { file: "shape.glb", stage: "shape" };
const at = (number: number, stage = "concept") => ({ round: `r${number}`, stage });

test("only the newest version with a result asks, and the others say why they do not", () => {
  assert.deepEqual(whatReviewAsks("lantern", versionsMade(picture, picture), waitingAt(at(1), at(2))), {
    asks: [{ ...at(2), version: 2, group: "2d" }],
    asksNothing: [{ ...at(1), version: 1, group: "2d", by: 2, why: "replaced by Version 2" }],
  });
});

test("a failed version replaces nothing", () => {
  const { asks, asksNothing } = whatReviewAsks(
    "lantern",
    versionsMade(picture, { ...picture, state: "failed" }),
    waitingAt(at(1)),
  );
  assert.deepEqual([asks.map(({ version }) => version), asksNothing], [[1], []]);
});

test("a new picture replaces no model, and a new model no picture", () => {
  const { asks } = whatReviewAsks(
    "anvil",
    versionsMade(picture, model, picture),
    waitingAt(at(1), at(2, "shape"), at(3)),
  );
  assert.deepEqual(
    asks.map(({ version }) => version),
    [2, 3],
  );
});

test("a step the newest version keeps still asks, each in the group of what it made", () => {
  const { asks } = whatReviewAsks(
    "anvil",
    versionsMade(picture, { ...model, kept: picture }),
    waitingAt(at(1), at(2, "shape")),
  );
  assert.deepEqual(
    asks.map(({ version, group }) => [version, group]),
    [
      [1, "2d"],
      [2, "3d"],
    ],
  );
});

test("an undecided result that asks nothing itself replaces nothing, and a settled one does", () => {
  const versions = versionsMade(picture, picture);
  const older = (settled: { round: string; stage: string }[]) =>
    whatReviewAsks("lantern", versions, { waiting: [at(1)], settled, approvedIn3d: [] }).asks.length;
  assert.deepEqual([older([]), older([at(2)])], [1, 0]);
});

test("while the version a person keeps waits, it alone asks, and the newest is asked after it", () => {
  const versions = versionsMade(picture, picture, picture, picture);
  const waiting = waitingAt(at(1), at(2), at(3), at(4));
  const { asks, asksNothing } = whatReviewAsks("lantern", versions, waiting, 2);
  assert.deepEqual(asks, [{ ...at(2), version: 2, group: "2d", asKept: true }]);
  assert.deepEqual(asksNothing.map(({ version, by, why }) => [version, by, why]).sort(), [
    [1, 4, "replaced by Version 4"],
    [3, 4, "replaced by Version 4"],
    [4, 2, "asked after Version 2, which you keep"],
  ]);
});

test("a kept version that is decided, or that is the newest, changes nothing", () => {
  const decided = versionsMade({ ...picture, state: "approved" }, picture);
  assert.deepEqual(
    whatReviewAsks("lantern", decided, waitingAt(at(2)), 1),
    whatReviewAsks("lantern", decided, waitingAt(at(2))),
  );
  const both = versionsMade(picture, picture);
  const waiting = waitingAt(at(1), at(2));
  assert.deepEqual(
    whatReviewAsks("lantern", both, waiting, 2).asks.map(({ version }) => version),
    whatReviewAsks("lantern", both, waiting).asks.map(({ version }) => version),
  );
});

test("a kept picture that waits leaves the newest model asking", () => {
  const { asks } = whatReviewAsks(
    "anvil",
    versionsMade(picture, model, picture),
    waitingAt(at(1), at(2, "shape"), at(3)),
    1,
  );
  assert.deepEqual(asks.map(({ version, group }) => [version, group]).sort(), [
    [1, "2d"],
    [2, "3d"],
  ]);
});

test("a picture the kept version takes over from an earlier one still asks, and a failed newest is not asked", () => {
  const taken = versionsMade(picture, { ...model, kept: picture }, picture);
  const { asks } = whatReviewAsks("anvil", taken, waitingAt(at(1), at(2, "shape"), at(3)), 2);
  assert.deepEqual(asks.map(({ version, group }) => [version, group]).sort(), [
    [1, "2d"],
    [2, "3d"],
  ]);
  const failed = versionsMade(picture, picture, { ...picture, state: "failed" });
  const found = whatReviewAsks("anvil", failed, waitingAt(at(1), at(2)), 1);
  assert.deepEqual(
    [found.asks.map(({ version }) => version), found.asksNothing.map(({ why }) => why)],
    [[1], ["asked after Version 1, which you keep"]],
  );
});

test("a kept picture that a 3D approval covers is not asked again", () => {
  const versions = versionsMade(picture, picture, { ...model, kept: picture });
  const waiting = { ...waitingAt(at(1), at(2)), approvedIn3d: [at(3, "shape")] };
  const found = whatReviewAsks("lantern", versions, waiting);
  const covered = found.asksNothing.filter(({ why }) => why.startsWith("covered"));
  assert.ok(covered.length > 0);
  for (const { version } of covered) assert.deepEqual(whatReviewAsks("lantern", versions, waiting, version), found);
});

test("a step between the two decisions is not asked on a kept version, and the newest still asks", () => {
  const goesOn = { next: "thurcast review approve lantern r1 concept" };
  const versions = versionsMade(picture, picture);
  const waiting = { ...waitingAt(at(2)), waiting: [{ ...at(1), goesOn }, at(2)] };
  assert.deepEqual(whatReviewAsks("lantern", versions, waiting, 1), whatReviewAsks("lantern", versions, waiting));
});

test("a QA gate of a newer version is left as it is while the kept one waits", () => {
  const versions = versionsMade(picture, picture);
  const waiting = { ...waitingAt(at(1)), waiting: [at(1), { ...at(2), gate: "qa" as const }] };
  const { asks } = whatReviewAsks("lantern", versions, waiting, 1);
  assert.deepEqual(asks.map(({ version, gate, asKept }) => [version, gate, asKept]).sort(), [
    [1, undefined, true],
    [2, "qa", undefined],
  ]);
});
