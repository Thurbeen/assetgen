import assert from "node:assert/strict";
import { mkdirSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { before, describe, test } from "node:test";
import { type Step, type StepsReport, stepsReport } from "../src/steps.ts";
import { at, liveStore, NOW } from "./live-store.ts";

function snapshot(folder: string): string[] {
  return readdirSync(folder, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => {
      const path = join(entry.parentPath, entry.name);
      return `${path} ${statSync(path).mtimeMs}`;
    })
    .sort();
}

const stepOf = (report: StepsReport, asset: string, round: string, id: string): Step => {
  const run = report.assets.find((a) => a.id === asset)?.runs.find((r) => r.round === round);
  const step = run?.steps.find((s) => s.id === id);
  assert.ok(step, `${asset} ${round} has no step ${id}: ${JSON.stringify(run?.steps.map((s) => s.id))}`);
  return step;
};

describe("a live store's steps", () => {
  let fixture: ReturnType<typeof liveStore>;
  let report: StepsReport;
  let before_: string[];

  before(() => {
    fixture = liveStore();
    before_ = snapshot(fixture.store);
    report = stepsReport(fixture.store, NOW, { findings: fixture.findings, reviewed: fixture.reviewed });
  });

  test("are read from what the pipeline wrote, and the store is left as it was", () => {
    assert.equal(report.runner, false);
    assert.equal(report.live, true);
    assert.deepEqual(snapshot(fixture.store), before_);
    assert.deepEqual(report.assets.map((a) => a.id).sort(), ["barrel", "crate", "lantern"]);
  });

  test("a stage done shows its times, its outputs and its metrics", () => {
    const concept = stepOf(report, "lantern", "first", "concept");
    assert.equal(concept.state, "done");
    assert.equal(concept.started_at, at(10));
    assert.equal(concept.ended_at, at(9));
    assert.deepEqual(
      concept.outputs.map(({ name, path, media }) => ({ name, path, media })),
      [{ name: "concept.png", path: "lantern/concept/first/concept.png", media: "image" }],
    );
    assert.deepEqual(concept.metrics, { peak_vram_gib: 2 });
  });

  test("a stage that started and has not ended is running, and its run too", () => {
    const views = stepOf(report, "lantern", "first", "views");
    assert.equal(views.state, "running");
    assert.equal(views.started_at, at(1));
    const run = report.assets.find((a) => a.id === "lantern")?.runs.find((r) => r.round === "first");
    assert.equal(run?.state, "running");
  });

  test("a failed stage carries its error and its batch's log, and an asset not drawn yet waits", () => {
    const crate = stepOf(report, "crate", "first", "concept");
    assert.equal(crate.state, "failed");
    assert.equal(crate.error, "RuntimeError: out of memory");
    assert.match(crate.log ?? "", /drawing crate/);
    assert.equal(stepOf(report, "barrel", "first", "concept").state, "queued");
  });

  test("the QA agent's open finding fails the QA gate, and its redraw is a run of its own", () => {
    const qa = stepOf(report, "lantern", "first", "views.qa");
    assert.equal(qa.kind, "gate");
    assert.equal(qa.gate, "qa");
    assert.equal(qa.state, "failed");
    assert.deepEqual(
      qa.findings.map(({ id, status, what }) => ({ id, status, what })),
      [{ id: "lantern-glow", status: "open", what: "the glow spills past the frame" }],
    );
    const redraw = stepOf(report, "lantern", "glow-fix", "concept");
    assert.match(redraw.detail, /redraw for lantern-glow/);
    assert.equal(stepOf(report, "lantern", "glow-fix", "concept.qa").state, "done");
  });

  test("the owner's approval closes the owner gate, and an older record gets its times from finished", () => {
    const owner = stepOf(report, "lantern", "glow-fix", "concept.gate");
    assert.equal(owner.state, "done");
    assert.equal(owner.ended_at, at(5));
    assert.deepEqual(
      owner.decisions.map(({ decision, by }) => ({ decision, by })),
      [{ decision: "approved", by: "owner" }],
    );
    assert.equal(stepOf(report, "lantern", "first", "views.gate").detail, "waits for views");
    const old = stepOf(report, "lantern", "glow-fix", "concept");
    const ended = new Date("2026-12-16T11:55:00").toISOString();
    assert.equal(old.ended_at, ended);
    assert.equal(old.started_at, new Date(Date.parse(ended) - 30_000).toISOString());
    const run = report.assets.find((a) => a.id === "lantern")?.runs.find((r) => r.round === "glow-fix");
    assert.equal(run?.state, "done");
  });
});

test("a malformed file in a live store drops only what it held, and a stage run outside a batch or after its .done still runs", () => {
  const fixture = liveStore();
  const pipeline = join(fixture.store, "_pipeline");
  writeFileSync(join(pipeline, "manifests", "broken.json"), '{"oops": 1}');
  writeFileSync(join(fixture.store, "crate", "work", "first", "asset.json"), "{ not json");
  writeFileSync(fixture.reviewed.replace("*", "2"), "[null, 3]");
  mkdirSync(join(fixture.store, "lantern", "work", "solo"));
  writeFileSync(
    join(fixture.store, "lantern", "work", "solo", "asset.json"),
    JSON.stringify({ stages: { concept: { status: "pending", started_at: at(2) }, views: "broken" } }),
  );
  writeFileSync(join(pipeline, "logs", "first.done"), "");
  utimesSync(join(pipeline, "logs", "first.done"), new Date(NOW - 30 * 60_000), new Date(NOW - 30 * 60_000));
  const report = stepsReport(fixture.store, NOW, { findings: fixture.findings, reviewed: fixture.reviewed });
  assert.deepEqual(report.assets.map((a) => a.id).sort(), ["barrel", "crate", "lantern"]);
  assert.equal(stepOf(report, "lantern", "first", "views").state, "running");
  assert.equal(stepOf(report, "crate", "first", "concept").state, "queued");
  assert.equal(stepOf(report, "lantern", "solo", "concept").state, "running");
});

test("a live store whose logs folder or work folder is a file, or whose metrics are not an object, still gives its runs", () => {
  const fixture = liveStore();
  const pipeline = join(fixture.store, "_pipeline");
  rmSync(join(pipeline, "logs"), { recursive: true });
  writeFileSync(join(pipeline, "logs"), "not a folder");
  mkdirSync(join(fixture.store, "barrel"));
  writeFileSync(join(fixture.store, "barrel", "work"), "not a folder");
  writeFileSync(
    join(fixture.store, "crate", "work", "first", "asset.json"),
    JSON.stringify({ stages: { concept: { status: "done", metrics: "broken" } } }),
  );
  const report = stepsReport(fixture.store, NOW, { findings: fixture.findings, reviewed: fixture.reviewed });
  const crate = stepOf(report, "crate", "first", "concept");
  assert.equal(crate.state, "done");
  assert.equal(crate.metrics, undefined);
  assert.equal(stepOf(report, "barrel", "first", "concept").state, "queued");
});

test("a stage record whose seconds give no valid start time still gives its run", () => {
  const fixture = liveStore();
  writeFileSync(
    join(fixture.store, "crate", "work", "first", "asset.json"),
    JSON.stringify({ stages: { concept: { status: "done", finished: "2026-12-16T11:00:00", seconds: 1e20 } } }),
  );
  const crate = stepOf(stepsReport(fixture.store, NOW), "crate", "first", "concept");
  assert.equal(crate.state, "done");
  assert.equal(crate.started_at, undefined);
});

test("a stage record whose times are not text still gives its run", () => {
  const fixture = liveStore();
  writeFileSync(
    join(fixture.store, "crate", "work", "first", "asset.json"),
    JSON.stringify({ stages: { concept: { status: "done", finished: { toString: 1 }, started_at: 5 } } }),
  );
  const crate = stepOf(stepsReport(fixture.store, NOW), "crate", "first", "concept");
  assert.equal(crate.state, "done");
  assert.equal(crate.started_at, undefined);
});
