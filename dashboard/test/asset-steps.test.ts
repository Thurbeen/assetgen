import assert from "node:assert/strict";
import { test } from "node:test";
import {
  type AssetVersions,
  chosenVersion,
  comparisonView,
  factLines,
  forgetComparison,
  forgetVersions,
  loadComparison,
  loadVersions,
  pairToCompare,
  type StepFacts,
  stationsOf,
  type VersionHeading,
  versionsOfAsset,
  whatMadeIt,
} from "../web/asset-steps.ts";

const WITHOUT_MODELS = { attached: [], says: () => "", model: () => undefined, slot: () => "", row: () => "" };

const GPU = { gpu: "NVIDIA A40", gpu_count: 1, gpu_memory_mib: 49_152 };
const RENTED: StepFacts["where"] = { place: "rented", machine: "box-1", provider: "runpod", cpu: false, ...GPU };

const shape = (more: Partial<StepFacts> = {}): StepFacts => ({
  step: "shape",
  label: "Shape",
  state: "checked",
  kept: null,
  round: "r1",
  comment: null,
  files: [{ name: "model.glb", path: "lantern/shape/r1/model.glb", sha256: "a", media: "model", place: "synced" }],
  tool: { name: "dense", version: "1.2.0" },
  model: { name: "TRELLIS.2", repository: "Comfy-Org/TRELLIS.2", revision: "430a9d09b2416687", licence: "MIT" },
  settings: { resolution: 1536 },
  seed: 1,
  where: RENTED,
  metrics: { peak_gpu_memory_mib: 27_955 },
  seconds: 465,
  cost: 0.0762,
  started_at: "2026-12-14T10:12:00Z",
  started_by: { kind: "agent", name: "props session" },
  batch: { name: "b1", title: "Props" },
  made_outside: null,
  error: null,
  ...more,
});

const heading = (version: number, started_from: number | null = null): VersionHeading => ({
  version,
  title: `Version ${version}`,
  at: "2026-12-14T10:12:00Z",
  comment: null,
  started_from,
  totals: { steps: 1, seconds: 1, cost: 0, without_seconds: 0, without_cost: 0 },
});

const plain = (html: string) => html.replaceAll(/<[^>]+>/g, "");

test("a rented step names its model, its card with the memory, its time and its cost", () => {
  assert.deepEqual(factLines(shape()), ["TRELLIS.2 · 430a9d0", "Rented · NVIDIA A40 48 GB", "7 min 45 s · $0.08"]);
});

test("a fact that is missing is named as not recorded, one by one", () => {
  const where = { ...RENTED, gpu: null, gpu_memory_mib: null };
  const lines = factLines(shape({ where, cost: null, model: { ...shape().model, revision: null } })).map(plain);
  assert.deepEqual(lines, [
    "TRELLIS.2 · revision: not recorded",
    "Rented · GPU: not recorded",
    "7 min 45 s · cost: not recorded",
  ]);
});

test("what made it holds the machine, the memory used and what the cost counts", () => {
  const made = plain(whatMadeIt(shape(), { price_per_hour: 0.59, basis: "its time on the rented machine" }));
  assert.match(made, /Rented · NVIDIA A40 48 GB · box-1 · runpod · used 27\.3 GB/);
  assert.match(made, /\$0\.08: its time on the rented machine, at \$0\.59 an hour/);
  assert.match(made, /by agent props session · Props/);
});

const heldStep = (version: number, step = "shape", round = "r1") => ({
  version,
  step,
  round,
  kept: false,
  batch: null,
});

test("the address opens the version it names, else the newest that holds its model or its step, else the current one", () => {
  const found = { versions: [1, 2, 3], current: 2, held: [heldStep(1), heldStep(2, "picture", "r2")] };
  const opened = (asked: { version?: string; model?: string; stage?: string }) =>
    chosenVersion(found, { version: null, model: null, stage: null, ...asked });
  assert.equal(opened({}), 2);
  assert.equal(opened({ version: "1" }), 1);
  assert.equal(opened({ version: "7" }), 2);
  assert.equal(opened({ model: "lantern/shape/r1/model.glb" }), 1);
  assert.equal(opened({ stage: "shape" }), 1);
  assert.equal(opened({ stage: "unknown" }), 2);
  const without = { ...found, current: null };
  assert.equal(chosenVersion(without, { version: null, model: null, stage: null }), 3);
});

test("steps that wait to run follow the recorded ones on the newest version only", () => {
  const found = twoVersions([shape()], [shape({ round: "r2" })]);
  const strip = [
    { step: "shape", state: "running" as const },
    { step: "bake", state: "queued" as const },
  ];
  const shown = (version: number) => stationsOf(found, version, strip, "rig").map(({ label, chip }) => [label, chip]);
  assert.deepEqual(shown(1), [["Shape", "done"]]);
  assert.deepEqual(shown(2), [
    ["Shape", "running"],
    ["Bake", "queued"],
    ["Rig", undefined],
  ]);
});

test("a version is compared with the one it started from, and the first with the next", () => {
  const versions = [heading(1), heading(2, 1), heading(3, 1)];
  assert.equal(pairToCompare(versions, versions[2]), "1-3");
  assert.equal(pairToCompare(versions, versions[0]), "1-2");
  assert.equal(pairToCompare([heading(1)], heading(1)), undefined);
});

const twoVersions = (first: StepFacts[], second: StepFacts[]): AssetVersions => ({
  asset: "lantern",
  versions: [heading(1), heading(2, 1)],
  held: [first, second].flatMap((steps, index) =>
    steps.map(({ step, round, kept }) => ({ ...heldStep(index + 1, step, round), kept: Boolean(kept) })),
  ),
  steps: new Map([
    [1, first],
    [2, second],
  ]),
});
const chips = (...asked: Parameters<typeof stationsOf>) => stationsOf(...asked).map(({ stage, chip }) => [stage, chip]);

test("a step that waits again belongs to the newest version, and the finished one stays done", () => {
  const picture = shape({ step: "picture", label: "Picture" });
  const found = twoVersions([picture, shape()], [{ ...picture, round: "r2" }]);
  const strip = [
    { step: "picture", state: "done" as const },
    { step: "shape", state: "queued" as const },
  ];
  assert.deepEqual(chips(found, 1, strip, undefined), [
    ["picture", "done"],
    ["shape", "done"],
  ]);
  assert.deepEqual(chips(found, 2, strip, undefined), [
    ["picture", "done"],
    ["shape", "queued"],
  ]);
});

test("a step only an older version finished is not a step of the newest", () => {
  const picture = shape({ step: "picture", label: "Picture" });
  const found = twoVersions([picture, shape()], [{ ...picture, round: "r2" }]);
  const strip = [
    { step: "picture", state: "done" as const },
    { step: "shape", state: "done" as const },
  ];
  assert.deepEqual(chips(found, 2, strip, undefined), [["picture", "done"]]);
});

test("a step that waits for a person is shown on the version that made it", () => {
  const picture = shape({ step: "picture", label: "Picture" });
  const found = twoVersions([picture, shape()], [{ ...picture, round: "r2" }]);
  const strip = [
    { step: "picture", state: "done" as const },
    { step: "shape", state: "waiting-for-you" as const },
  ];
  assert.deepEqual(chips(found, 1, strip, undefined), [
    ["picture", "done"],
    ["shape", "waiting-for-you"],
  ]);
  assert.deepEqual(chips(found, 2, strip, undefined), [["picture", "done"]]);
});

test("a step of a kept version that waits is shown on the versions that hold it, not on the newest", () => {
  const found: AssetVersions = {
    asset: "lantern",
    versions: [heading(1), heading(2, 1), heading(3, 1)],
    steps: new Map([
      [1, [shape()]],
      [2, [shape({ kept: { version: 1, round: shape().round } })]],
      [3, [shape({ round: "r3" })]],
    ]),
    held: [heldStep(1), { ...heldStep(2), kept: true }, heldStep(3, "shape", "r3")],
  };
  const strip = [{ step: "shape", state: "waiting-for-you" as const, round: shape().round }];
  assert.deepEqual(chips(found, 1, strip, undefined), [["shape", "waiting-for-you"]]);
  assert.deepEqual(chips(found, 2, strip, undefined), [["shape", "waiting-for-you"]]);
  assert.deepEqual(chips(found, 3, strip, undefined), [["shape", "done"]]);
});

test("a failed step that is queued or runs again says so, and else stays failed", () => {
  const found = twoVersions([shape()], [shape({ state: "failed", error: "out of memory" })]);
  const now = (state: "queued" | "running" | "failed") =>
    stationsOf(found, 2, [{ step: "shape", state }], undefined)[0];
  assert.equal(now("queued")?.chip, "queued");
  assert.equal(now("queued")?.reason, undefined);
  assert.equal(now("running")?.chip, "running");
  assert.equal(now("failed")?.chip, "failed");
  assert.equal(now("failed")?.reason, "out of memory");
});

type Read = Parameters<typeof loadVersions>[3];
const answers = (answer: (path: string) => unknown) => (async (path: string) => answer(path)) as Read;
const reportOf = (asset: string) => ({ asset, version: 1, versions: [heading(1)], held: [], steps: [shape()] });

function heldBack() {
  const waiting = new Map<string, (answer: unknown) => void>();
  const held = (path: string) => new Promise<unknown>((resolve) => waiting.set(path, resolve));
  const read = held as Read;
  return { read, answer: (path: string, value: unknown) => waiting.get(path)?.(value) };
}

test("a late answer for another asset does not replace the versions of the opened one", async () => {
  const slow = heldBack();
  await loadVersions(
    "anvil",
    undefined,
    false,
    answers(() => reportOf("anvil")),
  );
  const teapot = loadVersions("teapot", undefined, false, slow.read);
  await loadVersions(
    "anvil",
    undefined,
    false,
    answers(() => reportOf("anvil")),
  );
  slow.answer("/api/asset-steps?asset=teapot", reportOf("teapot"));
  await teapot;
  assert.equal(versionsOfAsset("anvil")?.asset, "anvil");
  assert.equal(versionsOfAsset("teapot"), undefined);
});

test("a refresh that fails keeps the versions that were read, and names the problem until one succeeds", async () => {
  await loadVersions(
    "lantern",
    undefined,
    false,
    answers(() => reportOf("lantern")),
  );
  await loadVersions("lantern", undefined, true, () => Promise.reject(new Error("the store is away")));
  assert.equal(versionsOfAsset("lantern")?.versions.length, 1);
  assert.equal(versionsOfAsset("lantern")?.problem, "the store is away");
  await loadVersions(
    "lantern",
    undefined,
    false,
    answers(() => reportOf("lantern")),
  );
  assert.equal(versionsOfAsset("lantern")?.problem, undefined);
});

test("a version the steps do not hold is read as the asset itself, with no problem in between", async () => {
  const asked: string[] = [];
  const read = <T>(url: string) => {
    asked.push(url);
    if (url.includes("version=")) return Promise.reject(new Error("fresh-pot has no Version 2"));
    return Promise.resolve({ versions: [], held: [], steps: [] } as T);
  };
  await loadVersions("fresh-pot", 2, false, read);
  assert.equal(asked.length, 2);
  assert.equal(versionsOfAsset("fresh-pot")?.problem, undefined);
  await loadVersions("fresh-pot", 2, true, () => Promise.reject(new Error("the store is away")));
  assert.equal(versionsOfAsset("fresh-pot")?.problem, "the store is away");
  forgetVersions();
});

test("only the version on show is asked, and one that was read is not asked again", async () => {
  const paths: string[] = [];
  const read = answers((path) => {
    paths.push(path);
    return { ...reportOf("jug"), version: Number(path.at(-1)), versions: [heading(1), heading(2, 1)] };
  });
  for (const version of [2, 1, 2]) await loadVersions("jug", version, false, read);
  assert.deepEqual(paths, ["/api/asset-steps?asset=jug&version=2", "/api/asset-steps?asset=jug&version=1"]);
  assert.deepEqual([...(versionsOfAsset("jug")?.steps.keys() ?? [])], [2, 1]);
});

test("a refresh that another version replaces leaves no outdated steps behind", async () => {
  const report = (version: number) => ({ ...reportOf("mug"), version, versions: [heading(1), heading(2, 1)] });
  await loadVersions(
    "mug",
    2,
    false,
    answers(() => report(2)),
  );
  const slow = heldBack();
  const refresh = loadVersions("mug", 2, true, slow.read);
  await loadVersions(
    "mug",
    1,
    false,
    answers(() => report(1)),
  );
  slow.answer("/api/asset-steps?asset=mug&version=2", report(2));
  await refresh;
  assert.deepEqual([...(versionsOfAsset("mug")?.steps.keys() ?? [])], [1]);
});

const DRAWING = { thumb: String, picture: String, blank: "L" };
const compareShown = (pair: string) =>
  plain(
    comparisonView("lantern", pair, DRAWING, {
      ...WITHOUT_MODELS,
      open: String,
      versions: [heading(1), heading(2), heading(3)],
    }),
  );
const compared = (a: number, b: number) => ({ asset: "lantern", a: heading(a), b: heading(b), steps: [] });

test("the comparison asked for last is the one shown, and one that failed is asked again", async () => {
  const slow = heldBack();
  const first = loadComparison("lantern", "1-2", false, slow.read);
  await loadComparison(
    "lantern",
    "1-3",
    false,
    answers(() => compared(1, 3)),
  );
  slow.answer("/api/asset-compare?asset=lantern&a=1&b=2", compared(1, 2));
  await first;
  assert.match(compareShown("1-3"), /Open Version 3/);
  const next = loadComparison("lantern", "1-2", false, slow.read);
  assert.match(compareShown("1-2"), /Open Version 3/, "the last comparison stays until the next one arrives");
  slow.answer("/api/asset-compare?asset=lantern&a=1&b=2", compared(1, 2));
  await next;
  assert.match(compareShown("1-2"), /Open Version 2/);
  await loadComparison("lantern", "2-3", false, () => Promise.reject(new Error("the store is away")));
  assert.match(compareShown("2-3"), /the store is away/);
  await loadComparison(
    "lantern",
    "2-3",
    false,
    answers(() => compared(2, 3)),
  );
  assert.match(compareShown("2-3"), /Open Version 3/);
});

test("an asset and a comparison that are opened again are read again", async () => {
  const later = { ...reportOf("bell"), version: 2, versions: [heading(1), heading(2, 1)] };
  await loadVersions(
    "bell",
    undefined,
    false,
    answers(() => reportOf("bell")),
  );
  forgetVersions();
  await loadVersions(
    "bell",
    undefined,
    false,
    answers(() => later),
  );
  assert.equal(versionsOfAsset("bell")?.versions.length, 2);
  await loadComparison(
    "lantern",
    "1-2",
    false,
    answers(() => compared(1, 2)),
  );
  forgetComparison();
  await loadComparison(
    "lantern",
    "1-2",
    false,
    answers(() => compared(1, 3)),
  );
  assert.match(compareShown("1-2"), /Open Version 3/);
});

async function secondCell(a: StepFacts, b: StepFacts, changed: object) {
  const nothing = { settings: [], model: null, place: null, seconds: null, cost: null };
  const step = { step: "shape", label: "Shape", a, b, same_record: false, same_settings: true };
  const report = { ...compared(1, 2), steps: [{ ...step, changed: { ...nothing, ...changed } }] };
  await loadComparison(
    "lantern",
    "1-2",
    true,
    answers(() => report),
  );
  const html = comparisonView("lantern", "1-2", DRAWING, { ...WITHOUT_MODELS, open: String, versions: [] });
  return html.slice(html.lastIndexOf('<div class="compare-cell">'));
}

test("a change that reads the same on both sides is not marked as a difference", async () => {
  const [a, b] = [shape(), shape({ where: { ...RENTED, machine: "box-2" } })];
  const cell = await secondCell(a, b, { place: { old: a.where, new: b.where } });
  assert.match(plain(cell), /Rented · NVIDIA A40 48 GB/);
  assert.doesNotMatch(cell, /→|class="diff"/);
});

test("a model added over one Thurcast made says so in the comparison", async () => {
  const added = shape({ made_outside: { with: null, licence: null } });
  const cell = await secondCell(shape(), added, {
    model: { old: shape().model, new: added.model },
    settings: [{ text: "resolution 1536 → not set" }],
  });
  assert.match(plain(cell), /made outside Thurcast/);
  assert.doesNotMatch(cell, /same settings|not set/);
  assert.doesNotMatch(cell, /billed|→/);
});
