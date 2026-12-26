import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { describe, test } from "node:test";
import type { Manifest, Review, StageRecord } from "../src/documents.ts";
import { type ReviewAsks, whatReviewAsks } from "../src/review-asks.ts";
import { currentModel, type LineEntry, versionLine } from "../src/version-line.ts";
import { versionsOf } from "../src/versions.ts";

const hashOf = (text: string) => createHash("sha256").update(text).digest("hex");
const PICTURE_MODEL = "black-forest-labs/FLUX.2-klein-4B@e7b7dc27f91deacad38e78976d1f2b499d76a294";
const PLACES = {
  here: { place: "this-computer", gpu: { name: "RTX 3070", memory_mib: 8192 } },
  rented: { place: "rented", gpu: { name: "RTX 4090", memory_mib: 24576 } },
} as const;

type Step = Partial<Omit<StageRecord, "outputs">> & { files?: string[]; from?: string[] };
type Round = { day: number; version?: number; redo_of?: string; comment?: string; steps: Record<string, Step> };

const seeded = (seed: number, model: string | null = PICTURE_MODEL): StageRecord["provenance"] => ({
  model_revision: model,
  tool_versions: {},
  seed,
  assetgen_commit: "unknown",
});

function recordOf(round: string, stage: string, { files = [], from = [], ...more }: Step): StageRecord {
  const paths = files.map((file) => `${stage}/${round}/${file}`);
  return {
    state: "checked",
    job_key: hashOf(`${round}/${stage}`),
    inputs: Object.fromEntries(from.map((path) => [`${path.split("/")[0]}/${path.split("/").at(-1)}`, hashOf(path)])),
    params: {},
    tool: { name: "fake", version: "1.0.0" },
    image: null,
    outputs: Object.fromEntries(paths.map((path) => [path, hashOf(path)])),
    metrics: {},
    provenance: { ...seeded(0, null), seed: null },
    ...more,
  };
}

const manifestOf = (rounds: Record<string, Round>): Manifest => ({
  version: 2,
  project: "props",
  id: "lantern",
  kind: "prop",
  rounds: Object.fromEntries(
    Object.entries(rounds).map(([name, { day, steps, ...round }]) => [
      name,
      {
        created_at: `2026-11-${String(day).padStart(2, "0")}T10:00:00.000Z`,
        ...round,
        stages: Object.fromEntries(Object.entries(steps).map(([stage, step]) => [stage, recordOf(name, stage, step)])),
      },
    ]),
  ),
});

const lineOf = (rounds: Record<string, Round>, reviews: Review[] = []) => versionLine(manifestOf(rounds), reviews);
const only = (entries: LineEntry[], version: number) => {
  const found = entries.find((entry) => entry.version === version);
  assert.ok(found, `no Version ${version}`);
  return found;
};
const picture = (seed: number, more: Step = {}): Step => ({ files: ["front.png"], params: { seed }, ...more });
const redo = (round: string, comment: string): Review => ({
  asset: "lantern",
  round,
  stage: "picture",
  decision: "redo",
  comment,
  outputs: {},
  by: "owner",
  at: "2026-11-02T10:00:00.000Z",
});

describe("the versions of an asset as one line", () => {
  test("three rounds with no run block are three versions, and nothing the record lacks is filled in", () => {
    const { versions, current } = lineOf({
      r1: { day: 3, steps: { picture: picture(12) } },
      r2: { day: 5, steps: { picture: picture(30) } },
      r3: { day: 9, steps: { picture: picture(31) } },
    });
    assert.deepEqual(
      versions.map(({ version, state, why, changed }) => [version, state, why, changed?.list.length ?? null]),
      [
        [1, "checked", null, null],
        [2, "checked", null, 1],
        [3, "checked", null, 1],
      ],
    );
    assert.equal(current, 3);
    assert.deepEqual(only(versions, 2).changed?.list, [
      {
        step: "picture",
        label: "Picture",
        what: "value",
        field: "seed",
        old: 12,
        new: 30,
        text: "seed 12 → 30",
      },
    ]);
    const { place, cost, seconds, model } = only(versions, 2).made_with ?? {};
    assert.deepEqual([place, cost, seconds, model], [null, null, null, null]);
  });

  test("two rounds with the same settings and seed say that nothing recorded differs", () => {
    const { versions } = lineOf({
      r1: { day: 3, steps: { picture: picture(12) } },
      r2: { day: 5, steps: { picture: picture(12) } },
    });
    assert.deepEqual(only(versions, 2).changed, { since: 1, recorded: true, list: [], more: 0 });
  });

  test("a seed that only the provenance holds still counts as a difference", () => {
    const settings = { params: { steps: 4 } };
    const { versions } = lineOf({
      r1: { day: 3, steps: { picture: picture(0, { ...settings, provenance: seeded(12) }) } },
      r2: { day: 5, steps: { picture: picture(0, { ...settings, provenance: seeded(30) }) } },
    });
    assert.deepEqual(
      only(versions, 2).changed?.list.map((change) => ("field" in change ? change.field : change.what)),
      ["seed"],
    );
  });

  test("an older record with no settings reads as not recorded, never as no difference", () => {
    const { versions } = lineOf({
      r1: { day: 3, steps: { picture: picture(0, { params: {} }) } },
      r2: { day: 5, steps: { picture: picture(12) } },
    });
    assert.deepEqual(only(versions, 2).changed, { since: 1, recorded: false, list: [], more: 0 });
  });

  test("the comment of a redo and the comment of a round are each the why, with where they were said", () => {
    const { versions } = lineOf(
      {
        r1: { day: 1, steps: { picture: picture(1) } },
        r2: { day: 3, redo_of: "r1", comment: "the handle is too thick", steps: { picture: picture(2) } },
        r3: { day: 4, redo_of: "r2", comment: "more detail on the glass", steps: { picture: picture(3) } },
        r4: { day: 5, comment: "run it again, brighter", steps: { picture: picture(4) } },
      },
      [redo("r1", "the handle is too thick")],
    );
    assert.deepEqual(
      versions.map(({ why }) => why),
      [
        null,
        { said: "the handle is too thick", in: "redo", on_version: 1 },
        { said: "more detail on the glass", in: "regenerate" },
        { said: "run it again, brighter", in: "regenerate" },
      ],
    );
  });

  test("a regenerate whose comment only contains the words of an earlier redo is not that redo", () => {
    const { versions } = lineOf(
      {
        r1: { day: 1, steps: { picture: picture(1) } },
        r2: { day: 3, redo_of: "r1", comment: "too thick on the left side", steps: { picture: picture(2) } },
      },
      [redo("r1", "too thick")],
    );
    assert.deepEqual(only(versions, 2).why, { said: "too thick on the left side", in: "regenerate" });
  });

  test("a failed round is an entry with its fault, no preview, and it is not the reason of the next one", () => {
    const { versions, current } = lineOf({
      r1: { day: 1, steps: { picture: picture(1) } },
      r2: { day: 2, steps: { picture: { params: { seed: 2 }, state: "failed", error: "out of GPU memory\ntrace" } } },
    });
    const failed = only(versions, 2);
    assert.deepEqual([failed.state, failed.results, failed.preview, failed.current], ["failed", [], null, false]);
    assert.deepEqual(failed.fault, {
      step: "picture",
      label: "Picture",
      state: "failed",
      said: "out of GPU memory\ntrace",
    });
    assert.equal(current, 1);
    const later = lineOf({
      r1: { day: 1, steps: { picture: picture(1) } },
      r2: { day: 2, steps: { picture: { params: { seed: 2 }, state: "failed", error: "out of GPU memory" } } },
      r3: { day: 3, version: 3, steps: { picture: picture(3) } },
    });
    assert.deepEqual([only(later.versions, 3).why, only(later.versions, 3).fault], [null, null]);
  });

  describe("a version whose 3D result a person approved", () => {
    const on = (day: number) => `2026-11-${String(day).padStart(2, "0")}T10:00:00.000Z`;
    const approval = (day: number, by = "owner", stage = "shape"): Review => ({
      ...redo("r1", ""),
      stage,
      decision: "approved",
      by,
      at: on(day),
    });
    const redoOn = (day: number, stage = "picture"): Review => ({ ...redo("r1", "taller"), stage, at: on(day) });
    const shape: Step = { files: ["model.glb"], state: "approved" };
    const redone: Step = { ...picture(1), state: "redo" };
    const failed: Step = { state: "failed", error: "out of GPU memory" };
    const stopped: Step = { state: "stopped", stop: { at: on(2), reason: "the limit was reached" } };
    const usesTheModel = { from: ["shape/r1/model.glb"] };
    const stateWith = (steps: Record<string, Step>, reviews: Review[]) =>
      lineOf({ r1: { day: 1, steps } }, reviews).versions[0]?.state;

    test("is approved, whatever a step before it says or a later step that asks nothing", () => {
      const cases: [string, Record<string, Step>, Review[]][] = [
        ["redo of the picture", { picture: redone, shape }, [redoOn(2)]],
        ["failed step", { badge: failed, shape }, []],
        ["stopped step", { badge: stopped, shape }, []],
        ["later render", { shape, clay: { files: ["still.png"], ...usesTheModel } }, []],
        [
          "later model on checks",
          { picture: redone, shape, game: { files: ["game.glb"], ...usesTheModel } },
          [redoOn(2)],
        ],
        ["later QA", { shape, qa: { state: "qa-passed", ...usesTheModel } }, []],
      ];
      assert.deepEqual(
        cases.map(([what, steps, reviews]) => [what, stateWith(steps, [...reviews, approval(3)])]),
        cases.map(([what]) => [what, "approved"]),
      );
    });

    test("says what came after the approval", () => {
      const startedOn = (day: number) => ({ run: { started_at: on(day) } }) as Partial<Step>;
      const cases: [string, Record<string, Step>, Review[]][] = [
        ["redo asked", { picture: redone, shape }, [redoOn(4)]],
        ["redo asked", { picture: redone, shape }, [redoOn(3)]],
        ["redo asked", { shape: { ...shape, state: "redo" } }, [redoOn(4, "shape")]],
        ["failed", { shape, game: { ...failed, ...usesTheModel } }, []],
        ["stopped", { shape, game: { ...stopped, ...usesTheModel } }, []],
        ["failed", { badge: { ...failed, ...startedOn(4) }, shape }, []],
        ["running", { shape, game: { state: "running", ...usesTheModel } }, []],
        ["queued", { shape, game: { state: "queued", ...usesTheModel } }, []],
      ];
      assert.deepEqual(
        cases.map(([, steps, reviews]) => stateWith(steps, [approval(3), ...reviews])),
        cases.map(([state]) => state),
      );
    });

    test("is not approved while a later model waits for the person", () => {
      const manifest = manifestOf({
        r1: { day: 1, steps: { shape, game: { files: ["game.glb"], ...usesTheModel } } },
      });
      const asked = whatReviewAsks("lantern", versionsOf(manifest), {
        waiting: [{ round: "r1", stage: "game" }],
        settled: [],
        approvedIn3d: [],
      });
      assert.equal(versionLine(manifest, [approval(3)], asked).versions[0]?.state, "checked");
    });

    test("does not hide a step that waits for the person before the model, or one that Review does not ask about", () => {
      const manifest = manifestOf({
        r1: { day: 1, steps: { picture: picture(1), shape, turntable: { files: ["still.png"], ...usesTheModel } } },
      });
      const { asks } = whatReviewAsks("lantern", versionsOf(manifest), {
        waiting: [{ round: "r1", stage: "picture" }],
        settled: [],
        approvedIn3d: [],
      });
      const at = { asset: "lantern", round: "r1", version: 1, by: 1, group: "3d" as const };
      const stateIf = (asked: ReviewAsks) => versionLine(manifest, [approval(3)], asked).versions[0]?.state;
      assert.equal(asks.length, 1);
      assert.deepEqual(
        [
          stateIf({ asks, asksNothing: [] }),
          stateIf({ asks: [], asksNothing: [{ ...at, stage: "turntable", why: "file missing" }] }),
          stateIf({ asks: [], asksNothing: [{ ...at, stage: "picture", why: "file missing" }] }),
        ],
        ["checked", "file missing", "approved"],
      );
    });

    test("says that a step ended badly after the approval, although it started before", () => {
      const ran = (from: number, to?: number): Partial<Step> =>
        ({ run: { started_at: on(from), ...(to ? { ended_at: on(to) } : {}) } }) as Partial<Step>;
      const stoppedOn = (day: number): Step => ({ ...stopped, ...ran(2), stop: { at: on(day), reason: "too slow" } });
      const stateAfter = (badge: Step) => stateWith({ badge, shape: { ...shape, ...ran(3, 3) } }, [approval(4)]);
      assert.deepEqual(
        [{ ...failed, ...ran(2, 6) }, { ...failed, ...ran(2, 3) }, stoppedOn(6), stoppedOn(3)].map(stateAfter),
        ["failed", "approved", "stopped", "approved"],
      );
    });

    test("reads only the last run of a step: a redo of the run that it replaced does not count", () => {
      const rounds = {
        r1: { day: 1, version: 1, steps: { picture: redone } },
        r2: { day: 2, version: 1, steps: { picture: picture(2), shape } },
      };
      const { versions } = lineOf(rounds, [{ ...approval(3), round: "r2" }, redoOn(4)]);
      assert.equal(only(versions, 1).state, "approved");
    });

    test("an agent's choice does not hide the redo of the person or a failed step, and neither does an approval that no longer counts", () => {
      const waits: Step = { ...shape, state: "checked" };
      assert.deepEqual(
        [
          stateWith({ picture: redone, shape }, [redoOn(2), approval(3, "session abc")]),
          stateWith({ badge: failed, shape }, [approval(3, "session abc")]),
          stateWith({ picture: redone, shape: waits }, [redoOn(2)]),
          stateWith({ picture: redone, shape: waits }, [redoOn(2), approval(3)]),
        ],
        ["redo asked", "failed", "redo asked", "redo asked"],
      );
    });

    test("still tells the fault, and does not change which version is current", () => {
      const rounds = {
        r1: { day: 1, version: 1, steps: { shape: { files: ["old.glb"] } } },
        r2: { day: 2, version: 2, steps: { badge: failed, shape } },
      };
      const { versions, current } = lineOf(rounds, [{ ...approval(3), round: "r2" }]);
      const { state, fault } = only(versions, 2);
      assert.deepEqual([state, fault?.said, current], ["approved", "out of GPU memory", 1]);
      assert.equal(currentModel(manifestOf(rounds)), "lantern/shape/r1/old.glb");
    });
  });

  describe("a version that has only a picture, which a person approved", () => {
    const approved: Step = { ...picture(2), state: "approved" };
    const failed: Step = { state: "failed", error: "out of GPU memory" };
    const approval = (stage: string, by = "owner"): Review => ({
      ...redo("r1", ""),
      stage,
      decision: "approved",
      by,
      at: "2026-11-03T10:00:00.000Z",
    });
    const stateWith = (steps: Record<string, Step>, ...reviews: Review[]) =>
      lineOf({ r1: { day: 1, steps } }, reviews).versions[0];

    const redoOf = (stage: string): Review => ({ ...redo("r1", "taller"), stage });

    test("is approved, although its preview failed, was stopped or was asked again", () => {
      const previews: Step[] = [failed, { state: "stopped" }, { ...picture(1), state: "redo" }];
      for (const preview of previews) {
        const version = stateWith({ preview, final: approved }, redoOf("preview"), approval("final"));
        assert.equal(version?.state, "approved", preview.state);
      }
      assert.equal(
        stateWith({ preview: failed, final: approved }, approval("final"))?.fault?.said,
        "out of GPU memory",
      );
    });

    test("still shows what the approval of a picture does not decide", () => {
      const on = (day: number) => `2026-11-${String(day).padStart(2, "0")}T10:00:00.000Z`;
      const earlier = { ...failed, run: { started_at: on(1), ended_at: on(2) } } as Step;
      const cases: [string, Record<string, Step>, Review[]][] = [
        [
          "checked",
          { concept: approved, final: { ...picture(3), from: ["concept/r1/front.png"] } },
          [approval("concept")],
        ],
        ["failed", { shape: earlier, final: approved }, [approval("final")]],
        ["failed", { "dense-shape": earlier, final: approved }, [approval("final")]],
        [
          "redo asked",
          { final: { ...picture(1), state: "redo" }, views: approved },
          [redoOf("final"), approval("views")],
        ],
        [
          "redo asked",
          { clip: { files: ["walk.mp4"], state: "redo" }, final: approved },
          [redoOf("clip"), approval("final")],
        ],
      ];
      assert.deepEqual(
        cases.map(([, steps, reviews]) => stateWith(steps, ...reviews)?.state),
        cases.map(([state]) => state),
      );
    });

    test("is not approved by an agent, and not once it has a model or a failed step made from the picture", () => {
      const usesThePicture = { from: ["final/r1/front.png"] };
      assert.deepEqual(
        [
          stateWith({ preview: failed, final: approved }, approval("final", "session abc")),
          stateWith({ final: approved, shape: { ...failed, ...usesThePicture } }, approval("final")),
          stateWith({ final: approved, shape: { files: ["model.glb"], ...usesThePicture } }, approval("final")),
          stateWith({ preview: failed, final: approved, shape: { files: ["model.glb"] } }, approval("final")),
        ].map((version) => version?.state),
        ["failed", "failed", "checked", "failed"],
      );
    });
  });

  test("an approved picture does not hide that the 3D step failed", () => {
    const steps = { picture: { ...picture(1), state: "approved" as const }, shape: { state: "failed" as const } };
    assert.equal(lineOf({ r1: { day: 1, steps } }).versions[0]?.state, "failed");
  });

  test("a stopped step says why it was stopped", () => {
    const stop = { at: "2026-11-02T10:00:00.000Z", reason: "the limit was reached" };
    const { versions } = lineOf({
      r1: { day: 1, steps: { picture: { state: "stopped", stop } } },
    });
    assert.deepEqual([versions[0]?.state, versions[0]?.fault?.said], ["stopped", "the limit was reached"]);
  });

  test("tries beside each other are one version: seeds in one step, and two runs of a step", () => {
    const files = ["try-7.glb", "try-8.glb", "still-try-7.png", "still-try-8.png"];
    const [together] = lineOf({ r1: { day: 1, steps: { shape: { files } } } }).versions;
    assert.deepEqual(together?.results, [
      {
        kind: "model",
        step: "shape",
        label: "Shape",
        furthest: true,
        try_count: 2,
        tries: [7, 8].map((seed) => ({
          name: `try ${seed}`,
          path: `lantern/shape/r1/try-${seed}.glb`,
          preview: `lantern/shape/r1/still-try-${seed}.png`,
        })),
      },
    ]);
    const { versions } = lineOf({
      a: { day: 1, version: 1, steps: { picture: picture(7, { provenance: seeded(7) }) } },
      b: { day: 1, version: 1, steps: { picture: picture(8, { provenance: seeded(8) }) } },
    });
    assert.equal(versions.length, 1);
    assert.deepEqual(
      versions[0]?.results[0]?.tries.map(({ name }) => name),
      ["seed 7", "seed 8"],
    );
  });

  test("a version that adds a rented model names the place, the kept picture and its furthest result", () => {
    const run = (where: keyof typeof PLACES, usd: number) => ({ where: PLACES[where], seconds: 60, cost: { usd } });
    const shape = (where: keyof typeof PLACES, resolution: number): Step => ({
      files: ["model.glb", "still.png", "turntable_01.png"],
      from: ["picture/r1/front.png"],
      params: { resolution },
      run: run(where, where === "rented" ? 0.41 : 0),
    });
    const { versions } = lineOf({
      r1: { day: 1, steps: { picture: picture(1, { run: run("here", 0) }), shape: shape("here", 512) } },
      r2: { day: 2, steps: { shape: shape("rented", 1024) } },
    });
    const [first, second] = [only(versions, 1), only(versions, 2)];
    assert.deepEqual(
      first.results.map(({ kind, furthest }) => [kind, furthest]),
      [
        ["picture", false],
        ["model", true],
      ],
    );
    assert.equal(first.preview, "lantern/shape/r1/still.png");
    assert.deepEqual(second.kept, [{ step: "picture", label: "Picture", version: 1 }]);
    assert.deepEqual(
      second.results.map(({ kind }) => kind),
      ["model"],
    );
    assert.deepEqual(
      second.changed?.list.map(({ what }) => what),
      ["value", "place"],
    );
    assert.deepEqual(
      [second.made_with?.place, second.made_with?.gpu, second.made_with?.cost],
      ["rented", "RTX 4090", 0.41],
    );
  });

  test("the same settings on another input, or with another program, are never called no difference", () => {
    const from = (file: string): Step => ({ files: ["front.png"], params: { steps: 4 }, from: [`design/r1/${file}`] });
    const design = { files: ["design-1.png", "design-2.png"] };
    const { versions } = lineOf({
      r1: { day: 1, steps: { design, picture: from("design-1.png") } },
      r2: { day: 2, version: 2, steps: { picture: from("design-2.png") } },
      r3: {
        day: 3,
        version: 3,
        steps: { picture: { ...from("design-2.png"), tool: { name: "fake", version: "2.0.0" } } },
      },
    });
    assert.deepEqual(only(versions, 2).changed?.list, [
      {
        step: "picture",
        label: "Picture",
        what: "input",
        names: ["design/design-2.png", "design/design-1.png"],
        count: 2,
      },
    ]);
    const since = lineOf({
      r1: { day: 1, steps: { picture: picture(1) } },
      r2: { day: 2, steps: { picture: picture(1, { tool: { name: "fake", version: "2.0.0" } }) } },
    });
    assert.deepEqual(
      only(since.versions, 2).changed?.list.map(({ what }) => what),
      ["program"],
    );
  });

  test("an input the version made again itself is not a change of its own", () => {
    const steps = (round: string, seed: number) => ({
      picture: picture(seed),
      shape: { files: ["model.glb"], params: { steps: 4 }, from: [`picture/${round}/front.png`] },
    });
    const { versions } = lineOf({
      r1: { day: 1, version: 1, steps: steps("r1", 1) },
      r2: { day: 2, version: 2, steps: steps("r2", 2) },
    });
    assert.deepEqual(
      only(versions, 2).changed?.list.map((change) => ("field" in change ? change.field : change.what)),
      ["seed"],
    );
  });

  const shapeTries = { files: ["try-1.glb", "try-2.glb"] };
  const previewsOf = (steps: Record<string, Step>) =>
    lineOf({ r1: { day: 1, steps } })
      .versions[0]?.results.at(-1)
      ?.tries.map(({ preview }) => preview);

  test("a try takes the picture a later step made of it, and never the picture of another try", () => {
    const both = ["shape/r1/try-1.glb", "shape/r1/try-2.glb"];
    const winner = { files: ["try-1-front.png", "try-2-front.png"], from: both };
    assert.deepEqual(previewsOf({ shape: shapeTries, winner }), [
      "lantern/winner/r1/try-1-front.png",
      "lantern/winner/r1/try-2-front.png",
    ]);
    const second = { files: ["still.png"], from: ["shape/r1/try-2.glb"] };
    assert.deepEqual(previewsOf({ shape: shapeTries, render: second }), [null, "lantern/render/r1/still.png"]);
    assert.deepEqual(previewsOf({ shape: { files: [...shapeTries.files, "still.png"] } }), [null, null]);
  });

  test("a lone model takes only a picture made of it, never the pictures of the tries before it", () => {
    const winner = (...files: string[]): Step => ({
      files: ["view-front.png", ...files.map((name) => `${name}-front.png`)],
    });
    const tried = ["shape/r1/try-1.glb", "shape/r1/try-2.glb"];
    const texture = { files: ["textured.glb"], from: ["shape/r1/try-2.glb"] };
    const steps = { shape: shapeTries, winner: { ...winner("try-1", "try-2"), from: tried }, texture };
    assert.deepEqual(previewsOf(steps), [null]);
    const render = { files: ["still.png"], from: ["texture/r1/textured.glb"] };
    assert.deepEqual(previewsOf({ ...steps, render }), ["lantern/render/r1/still.png"]);
    const oneTry = { shape: { files: ["try-1.glb"] }, winner: { ...winner("try-1"), from: ["shape/r1/try-1.glb"] } };
    assert.deepEqual(previewsOf(oneTry), ["lantern/winner/r1/try-1-front.png"]);
  });

  test("of two failed runs of a step the last one counts, and a run that waits has no fault", () => {
    const failed = (resolution: number, error: string): Step => ({ state: "failed", error, params: { resolution } });
    const rounds = {
      r1: { day: 1, steps: { shape: { files: ["model.glb"], params: { resolution: 512 } } } },
      r2: { day: 2, version: 2, steps: { shape: failed(1024, "first") } },
      r3: { day: 3, version: 2, steps: { shape: failed(768, "second") } },
    };
    const twice = only(lineOf(rounds).versions, 2);
    assert.equal(twice.fault?.said, "second");
    assert.deepEqual(
      twice.changed?.list.map((change) => ("new" in change ? change.new : change.what)),
      [768],
    );
    const waits = { ...rounds, r3: { day: 3, version: 2, steps: { shape: { state: "queued" as const } } } };
    const queued = only(lineOf(waits).versions, 2);
    assert.deepEqual([queued.state, queued.fault], ["queued", null]);
  });

  test("inputs are compared by name: swapped, dropped and replaced ones are each said", () => {
    const namesAfter = (now: Record<string, string>) => {
      const manifest = manifestOf({
        r1: { day: 1, steps: { shape: { files: ["model.glb"], params: { steps: 4 } } } },
        r2: { day: 2, steps: { shape: { files: ["model.glb"], params: { steps: 4 } } } },
      });
      const give = (round: string, inputs: Record<string, string>) => {
        const shape = manifest.rounds[round]?.stages.shape;
        assert.ok(shape);
        shape.inputs = Object.fromEntries(Object.entries(inputs).map(([name, file]) => [name, hashOf(file)]));
      };
      give("r1", { front: "a", side: "b" });
      give("r2", now);
      const list = only(versionLine(manifest, []).versions, 2).changed?.list ?? [];
      return list.flatMap((change) => (change.what === "input" ? change.names : []));
    };
    assert.deepEqual(namesAfter({ front: "b", side: "a" }), ["front", "side"]);
    assert.deepEqual(namesAfter({ front: "a" }), ["side"]);
    assert.deepEqual(namesAfter({ front: "c" }), ["front", "side"]);
    assert.deepEqual(namesAfter({ front: "a", profile: "b" }), [], "the same file under another name");
  });

  test("a redo comment stays a redo comment when a later step runs in the same round", () => {
    const steps = (seed: number, sentBack: object = {}) => ({
      picture: picture(seed, { params: { seed, ...sentBack } }),
      shape: { files: ["model.glb"] },
    });
    const { versions } = lineOf(
      {
        r1: { day: 1, steps: steps(1) },
        r2: { day: 3, redo_of: "r1", comment: "thinner", steps: steps(1, { redo_comments: ["thinner"] }) },
      },
      [redo("r1", "thinner")],
    );
    assert.deepEqual(only(versions, 2).why, { said: "thinner", in: "redo", on_version: 1 });
  });

  test("the preview of a picture is its front, also when the back is recorded first", () => {
    const files = ["seed-1-back.cutout.png", "seed-1-left.cutout.png", "seed-1.cutout.png"];
    const { versions } = lineOf({ r1: { day: 1, steps: { cutout: { files } } } });
    assert.equal(only(versions, 1).preview, "lantern/cutout/r1/seed-1.cutout.png");
  });

  test("models made side by side by several steps are tries of one result", () => {
    const coarse = (seed: number) => ({ files: ["coarse.glb"], params: { seed } });
    const dense = (seed: number) => ({
      files: ["mesh.glb", "view_front.png"],
      from: [`trellis-2-seed-${seed}/r1/coarse.glb`],
    });
    const { versions } = lineOf({
      r1: {
        day: 1,
        steps: {
          "trellis-2-seed-1": coarse(1),
          "direct3d-v3-seed-1": dense(1),
          "trellis-2-seed-2": coarse(2),
          "direct3d-v3-seed-2": dense(2),
        },
      },
    });
    const [model] = only(versions, 1).results;
    assert.equal(model?.try_count, 2);
    assert.deepEqual(
      model?.tries.map(({ path }) => path),
      ["lantern/direct3d-v3-seed-1/r1/mesh.glb", "lantern/direct3d-v3-seed-2/r1/mesh.glb"],
    );
    assert.equal(new Set(model?.tries.map(({ name }) => name)).size, 2, "each try has its own name");
  });

  test("a model that came later stands for the version, and an older unused one is not a try of it", () => {
    const shape = { files: ["model.glb", "still.png"] };
    const added = lineOf({
      r1: { day: 1, version: 1, steps: { shape } },
      r2: { day: 2, version: 1, steps: { game: { ...shape, tool: { name: "added", version: "1.0.0" } } } },
    });
    const [entry] = added.versions;
    assert.equal(entry?.preview, "lantern/game/r2/still.png");
    assert.deepEqual([entry?.results.length, entry?.results[0]?.try_count], [1, 1]);
    const reduced = lineOf({
      r1: { day: 1, version: 1, steps: { "dense-seed-1": shape, "dense-seed-2": shape } },
      r2: { day: 2, version: 1, steps: { reduce: { files: ["model.glb"], from: ["dense-seed-2/r1/model.glb"] } } },
    });
    assert.deepEqual(
      reduced.versions[0]?.results[0]?.tries.map(({ path }) => path),
      ["lantern/reduce/r2/model.glb"],
    );
  });

  test("taking another seed of the same set is said, also when both were drawn again", () => {
    const round = (name: string, chosen: number) => ({
      cutout: { files: ["seed-1.cutout.png", "seed-2.cutout.png"] },
      shape: { files: ["model.glb"], params: { steps: 4 }, from: [`cutout/${name}/seed-${chosen}.cutout.png`] },
    });
    const { versions } = lineOf({
      r1: { day: 1, version: 1, steps: round("r1", 1) },
      r2: { day: 2, version: 2, steps: round("r2", 2) },
    });
    const said = only(versions, 2).changed?.list.flatMap((change) => (change.what === "input" ? change.names : []));
    assert.deepEqual(said, ["cutout/seed-2.cutout.png", "cutout/seed-1.cutout.png"]);
  });

  test("an input that a step stopped taking is said, also when its step ran again", () => {
    const round = (name: string, ...taken: string[]) => ({
      picture: { files: ["front.png", "side.png"] },
      shape: { files: ["model.glb"], params: { steps: 4 }, from: taken.map((file) => `picture/${name}/${file}`) },
    });
    const { versions } = lineOf({
      r1: { day: 1, version: 1, steps: round("r1", "front.png", "side.png") },
      r2: { day: 2, version: 2, steps: round("r2", "front.png") },
    });
    const said = only(versions, 2).changed?.list.flatMap((change) => (change.what === "input" ? change.names : []));
    assert.deepEqual(said, ["picture/side.png"]);
  });

  test("a newer version takes the place of the current one only when none of its steps failed, stopped or runs", () => {
    const GAME = "lantern/game/r1/model.glb";
    const SHAPE = "lantern/shape/r2/mesh.glb";
    const game = { files: ["model.glb"], from: ["shape/r1/mesh.glb"] };
    const first = { day: 1, version: 1, steps: { shape: { files: ["mesh.glb"] }, game } };
    const withSecond = (steps: Record<string, Step>) => ({ r1: first, r2: { day: 2, version: 2, steps } });
    const shape = { files: ["mesh.glb"] };
    const cases: [Record<string, Step>, number, string][] = [
      [{ shape }, 2, SHAPE],
      [{ shape, game: { state: "failed", error: "out of memory" } }, 1, GAME],
      [{ shape, game: { state: "running" } }, 1, GAME],
      [{ shape, game: { state: "stopped" } }, 1, GAME],
      [{ shape: { ...shape, state: "produced" } }, 1, GAME],
    ];
    for (const [steps, version, model] of cases) {
      const rounds = withSecond(steps);
      assert.deepEqual([lineOf(rounds).current, currentModel(manifestOf(rounds))], [version, model]);
    }
    const onlyOne = { r1: { day: 1, steps: { shape, game: { state: "failed" as const, error: "out of memory" } } } };
    assert.deepEqual([lineOf(onlyOne).current, currentModel(manifestOf(onlyOne))], [1, "lantern/shape/r1/mesh.glb"]);
  });

  test("a version Review no longer asks about stays current while the one that replaced it has a failed step", () => {
    const shape = { files: ["mesh.glb"] };
    const manifest = manifestOf({
      r1: { day: 1, version: 1, steps: { shape } },
      r2: {
        day: 2,
        version: 2,
        steps: { shape: { ...shape, state: "approved" }, game: { state: "failed", error: "out of memory" } },
      },
    });
    const asked = whatReviewAsks("lantern", versionsOf(manifest), {
      waiting: [{ round: "r1", stage: "shape" }],
      settled: [],
      approvedIn3d: [],
    });
    const { versions, current } = versionLine(manifest, [], asked);
    assert.deepEqual([current, only(versions, 1).state], [1, "replaced by Version 2"]);
    assert.equal(currentModel(manifest), "lantern/shape/r1/mesh.glb");
  });

  test("a version that only draws an earlier model again has that picture as its result", () => {
    const clay = { files: ["still.png"], from: ["shape/r1/model.glb"] };
    const { versions, current } = lineOf({
      r1: { day: 1, steps: { shape: { files: ["model.glb"] }, clay } },
      r2: { day: 2, steps: { clay } },
    });
    assert.deepEqual([only(versions, 2).preview, current], ["lantern/clay/r2/still.png", 2]);
  });

  test("the state and the fault come from the last run of each step", () => {
    const failedCheck = {
      state: "produced" as const,
      checks: [{ name: "size", passed: false, value: 1, limit: 2, message: "too small" }],
    };
    const cases: [Record<string, Step>, string, string | undefined][] = [
      [{ picture: picture(1, failedCheck) }, "failed", "too small"],
      [{ picture: picture(1, { state: "qa-passed" }) }, "checked", undefined],
      [{ picture: picture(1, { state: "approved" }) }, "approved", undefined],
      [{ picture: picture(1, { state: "approved" }), shape: { files: ["model.glb"] } }, "checked", undefined],
      [{ picture: picture(1, { state: "running" }) }, "running", undefined],
      [{ picture: picture(1), shape: { state: "failed", error: "no memory" } }, "failed", "no memory"],
    ];
    for (const [steps, state, said] of cases) {
      const [entry] = lineOf({ r1: { day: 1, steps } }).versions;
      assert.deepEqual([entry?.state, entry?.fault?.said], [state, said]);
    }
  });

  test("a long list of changes or tries is cut, and the rest is counted", () => {
    const settings = (value: number) => Object.fromEntries(Array.from({ length: 10 }, (_, n) => [`key${n}`, value]));
    const files = Array.from({ length: 12 }, (_, n) => `seed-${n}.png`);
    const { versions } = lineOf({
      r1: { day: 1, steps: { picture: { files, params: settings(1) } } },
      r2: { day: 2, steps: { picture: { files, params: settings(2) } } },
    });
    const { changed, results } = only(versions, 2);
    assert.deepEqual([changed?.list.length, changed?.more], [8, 2]);
    assert.deepEqual([results[0]?.tries.length, results[0]?.try_count], [8, 12]);
  });

  test("a longer prompt shows only the words that were added", () => {
    const { versions } = lineOf({
      r1: { day: 1, steps: { picture: picture(1, { params: { prompt: "a brass lantern" } }) } },
      r2: { day: 2, steps: { picture: picture(1, { params: { prompt: "a brass lantern thin handle" } }) } },
    });
    assert.deepEqual(only(versions, 2).changed?.list, [
      {
        step: "picture",
        label: "Picture",
        what: "words",
        field: "prompt",
        added: ["thin handle"],
        removed: [],
        text: "prompt + “thin handle”",
      },
    ]);
  });

  test("a step with 420 inputs and 420 outputs is read at once", () => {
    const sheets = Array.from({ length: 420 }, (_, index) => `try-${index}.png`);
    const series = { files: sheets, from: sheets.map((file) => `sheets/r1/${file}`) };
    const manifest = manifestOf({ r1: { day: 1, steps: { sheets: { files: sheets }, series } } });
    const started = performance.now();
    const { versions } = versionLine(manifest, []);
    const took = performance.now() - started;
    assert.equal(versions.length, 1);
    assert.ok(took < 1000, `the line took ${Math.round(took)} ms`);
  });
});

describe("a version a person keeps comes before the newest one that ended well", () => {
  const kept = { version: 1, kept_by: "owner", kept_at: "2026-11-09T10:00:00.000Z", was: 3 };
  const rounds: Record<string, Round> = {
    r1: { day: 1, version: 1, steps: { shape: { files: ["model.glb"] }, texture: { state: "failed" } } },
    r2: { day: 2, version: 2, steps: { shape: { files: ["model.glb"] } } },
    r3: { day: 3, version: 3, steps: { shape: { files: ["model.glb"] } } },
  };

  test("it is current with its model, also when a step of it failed", () => {
    const manifest = manifestOf(rounds);
    const line = versionLine(manifest, [], undefined, kept);
    assert.equal(line.versions[0]?.state, "failed");
    assert.deepEqual([versionLine(manifest, []).current, currentModel(manifest)], [3, "lantern/shape/r3/model.glb"]);
    assert.deepEqual(
      [line.current, currentModel(manifest, versionsOf(manifest), kept)],
      [1, "lantern/shape/r1/model.glb"],
    );
  });

  test("a kept version with only a picture shows no model of another one", () => {
    const pictured = manifestOf({ ...rounds, r1: { day: 1, version: 1, steps: { picture: { files: ["a.png"] } } } });
    assert.equal(currentModel(pictured, versionsOf(pictured), kept), null);
  });

  test("a kept version shows the model it takes over from an earlier one", () => {
    const taken = manifestOf({
      r1: { day: 1, version: 1, steps: { shape: { files: ["model.glb"] } } },
      r2: { day: 2, version: 2, steps: { check: { files: ["view.png"], from: ["shape/r1/model.glb"] } } },
      r3: { day: 3, version: 3, steps: { shape: { files: ["model.glb"] } } },
    });
    const versions = versionsOf(taken);
    const holders = versions.filter(({ steps }) => steps.some((step) => step.kept && step.stage === "shape"));
    assert.deepEqual(
      holders.map(({ number }) => number),
      [2],
    );
    assert.equal(currentModel(taken, versions, { ...kept, version: 2 }), "lantern/shape/r1/model.glb");
  });
});
