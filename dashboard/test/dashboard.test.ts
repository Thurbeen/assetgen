import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import {
  chmodSync,
  closeSync,
  existsSync,
  globSync,
  mkdirSync,
  fstatSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, describe, test } from "node:test";
import { loadDashboard } from "../src/config.ts";
import { startDashboard } from "./dashboard-server.ts";

const PNG = Buffer.from("\x89PNG fixture", "latin1");

const writeJson = (path: string, data: unknown) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(data));
};

function buildStore(root: string): string {
  const store = join(root, "store");
  const pipeline = join(store, "_pipeline");
  writeJson(join(pipeline, "coverage.json"), {
    total: 3,
    covered: 1,
    partial: 1,
    missing: 1,
    rows: [
      { id: "robot", kind: "folk", status: "covered" },
      { id: "axe", kind: "weapon", status: "partial" },
      { id: "rock", kind: "prop", status: "covered", round: "r0", present: ["front"] },
      { id: "gem", kind: "prop", status: "covered", round: "g1+g1-top", present: ["front", "top"] },
      { id: "idol", kind: "prop", status: "covered", round: "i1", present: ["front"] },
      { id: "orb", kind: "prop", status: "covered", round: "o1", present: ["front"] },
      { id: "vase", kind: "prop", status: "covered", round: "v1+v1-top", present: ["front", "top"] },
      { id: "jar", kind: "prop", status: "covered", round: "j1", present: ["front"] },
      {
        id: "hex",
        kind: "floorpiece",
        status: "covered",
        round: "h1+h1-top+h1-left",
        present: ["front", "top", "left"],
      },
      { id: "lamp", kind: "prop", status: "covered", round: "c1+c2+c3-top", present: ["front", "back", "top"] },
      { id: "lamp-d", kind: "prop", status: "covered", round: "d1+d1-left", present: ["front", "back", "left"] },
      { id: "urn", kind: "prop", status: "covered", round: "u2", present: ["front", "back"] },
      { id: "broken", round: 5, present: "front" },
      null,
    ],
  });
  const roundsOf: Record<string, string[]> = {
    gem: ["g1", "g1-top"],
    vase: ["v1", "v1-top", "v1-back", "v2"],
    idol: ["i1"],
    orb: ["o1"],
    rock: ["r0"],
    jar: ["j1"],
    hex: ["h1", "h1-top", "h1-left"],
  };
  for (const [asset, rounds] of Object.entries(roundsOf)) {
    const manifest: { rounds: Record<string, unknown> } = { rounds: {} };
    for (const round of rounds) {
      mkdirSync(join(store, asset, "concept", round), { recursive: true });
      writeFileSync(join(store, asset, "concept", round, "concept.png"), PNG);
      manifest.rounds[round] = {
        stages: { concept: { files: { [`concept/${round}/concept.png`]: `sha-${asset}-${round}` } } },
      };
    }
    writeJson(join(store, asset, "manifest.json"), manifest);
  }
  const byHash: Record<string, Record<string, string>> = {
    lamp: {
      "concept/c1/concept.png": "sha-front",
      "concept/c2/concept.png": "sha-front",
      "views/c2/concept_back.png": "sha-back",
      "views/c2/concept_top.png": "sha-top",
      "concept/c3-top/concept.png": "sha-front",
    },
    urn: {
      "concept/u1/concept.png": "sha-urn-first-front",
      "views/u1/concept_back.png": "sha-urn-back",
      "concept/u2/concept.png": "sha-urn-second-front",
      "views/u2/concept_back.png": "sha-urn-back",
    },
    "lamp-d": {
      "concept/d1/concept.png": "",
      "views/d1/concept_back.png": "",
      "views/d1-left/concept_left.png": "sha-gone",
      "concept/d1-left/concept.png": "sha-left",
    },
  };
  for (const [asset, files] of Object.entries(byHash)) {
    for (const file of Object.keys(files).filter((f) => !f.includes("sha-gone") && files[f] !== "sha-gone")) {
      mkdirSync(join(store, asset, dirname(file)), { recursive: true });
      writeFileSync(join(store, asset, file), PNG);
    }
    const rounds = [...new Set(Object.keys(files).map((f) => f.split("/")[1]))];
    writeJson(join(store, asset, "manifest.json"), {
      rounds: Object.fromEntries(
        rounds.map((round) => [
          round,
          {
            stages: {
              concept: { files: Object.fromEntries(Object.entries(files).filter(([f]) => f.split("/")[1] === round)) },
            },
          },
        ]),
      ),
    });
  }
  writeJson(join(pipeline, "manifests", "r1.json"), {
    round: "r1",
    assets: [
      { id: "robot", views: ["left", "right"] },
      { id: "axe", views: [] },
    ],
  });
  writeJson(join(pipeline, "manifests", "r2.json"), {
    round: "r2",
    assets: [{ id: "rock", views: ["back"] }, { views: ["left"] }, null],
  });
  writeJson(join(pipeline, "manifests", "qa9-prop.json"), {
    round: "qa9",
    assets: [{ id: "rock", views: [], description: "manifest description of a rock" }],
  });
  mkdirSync(join(pipeline, "logs"));
  writeFileSync(join(pipeline, "logs", "r0.done"), "");
  writeFileSync(join(pipeline, "queue.txt"), "r0 r1 r2\n");
  mkdirSync(join(store, "robot", "work", "r1"), { recursive: true });
  writeFileSync(join(store, "robot", "work", "r1", "concept.png"), PNG);
  writeFileSync(join(store, "robot", "work", "r1", "concept_left.png"), PNG);
  writeJson(join(store, "rock", "work", "qa9", "asset.json"), {
    prompt: "A single grounded mossy rock, seen from the front.",
  });
  return store;
}

function buildQa(root: string): string {
  const qa = join(root, "qa");
  writeJson(join(qa, "findings.json"), [
    {
      id: "f1",
      asset: "robot",
      kind: "folk",
      view: "left",
      round: "r1",
      file: "robot/work/r1/concept_left.png",
      severity: "major",
      status: "closed",
      pass: 1,
      what: "left view faces the right edge",
      fix: "redraw facing the left edge",
      queued_as: "r1",
    },
    {
      id: "f2",
      asset: "rock",
      kind: "prop",
      view: "front",
      round: "r0",
      file: "rock/views/r0/concept.png",
      severity: "minor",
      status: "requested",
      pass: 1,
      what: "the rock floats above the ground",
      fix: "set the rock on the ground",
      queued_as: "qa9",
    },
    {
      id: "f3",
      asset: "robot",
      kind: "folk",
      view: "right",
      round: "r1",
      file: "robot/work/r1/concept_right.png",
      severity: "major",
      status: "requested",
      pass: 2,
      what: "the right hand has six fingers",
      fix: "redraw the hand with five fingers",
    },
    {
      id: "f4",
      asset: "jar",
      kind: "prop",
      round: "j1",
      severity: "medium",
      status: "requested",
      pass: 0,
      what: "the jar's palette is off in every view",
    },
    null,
  ]);
  writeJson(join(qa, "sheets", "index-p1.json"), [
    { asset: "gem", view: "front", round: "g1" },
    { asset: "gem", view: "top", round: "g1-top" },
    { asset: "idol", view: "front", round: "i1" },
    { asset: "vase", view: "front", round: "v1" },
    { asset: "vase", view: "top", round: "v1-top" },
    { asset: "rock", view: "front", round: "r0" },
    { asset: "jar", view: "front", round: "j1" },
    { asset: "hex", view: "front", round: "h1" },
    { asset: "hex", view: "top", round: "h1-top" },
    { asset: "lamp", view: "front", round: "c1" },
    { asset: "lamp", view: "back", round: "c2" },
    { asset: "lamp", view: "top", round: "c2" },
    { asset: "lamp-d", view: "front", round: "d1" },
    { asset: "lamp-d", view: "back", round: "d1" },
    { asset: "lamp-d", view: "left", round: "d1-left" },
  ]);
  return qa;
}

function buildFleet(root: string): string {
  writeJson(join(root, "tasks.json"), [
    {
      metadata: {
        name: "concept-images",
        labels: { "example/request": "concept images", "example/project": "default" },
      },
      status: {
        phase: "Briefed",
        declared: [
          { kind: "Question", id: "gate-palette-g14" },
          { kind: "Question", id: "gate-style-g3" },
          { kind: "ChangeRequest", url: "https://example.test/o/r/pull/1", name: "cr-open" },
          { kind: "Artifact", id: "plan", title: "Batch plan", revision: 2 },
        ],
        answered: { "gate-style-g3": {} },
        conditions: [{ type: "Paused", status: "True" }],
        result: { generation: 14, outcome: "stuck" },
      },
    },
    {
      metadata: {
        name: "gem-review",
        labels: {
          "example/project": "default",
          "example/role": "review",
          "example/step": "qa",
          "example/asset": "gem, rock",
          "example/run": "b7",
        },
      },
      status: {
        phase: "Running",
        declared: [
          { kind: "Question", id: "gate-qa-g1", text: "Keep the glow?" },
          { kind: "Finding", id: "seam", title: "Seam on the back", severity: "minor" },
        ],
      },
    },
    {
      metadata: { name: "other-project-task", labels: { "example/project": "elsewhere" } },
      status: { phase: "Running" },
    },
    {
      metadata: { name: "shared-task", labels: { "example/project": "default" } },
      status: { phase: "Running", declared: [{ kind: "Decision" }] },
    },
    { metadata: { name: "machine-task" }, status: { phase: "Running" } },
    { metadata: { name: "blank-project-task", labels: { "example/project": "" } }, status: { phase: "Running" } },
  ]);
  writeJson(join(root, "crs.json"), [
    { metadata: { name: "cr-open" }, status: { conditions: [{ type: "Settled", status: "False" }] } },
  ]);
  const fleet = join(root, "fleet");
  writeFileSync(
    fleet,
    `#!/bin/sh\ncase "$1 $2" in 'list task') cat '${join(root, "tasks.json")}';; 'list changerequest') cat '${join(root, "crs.json")}';; send*) printf '%s\\0' "$@" >> '${join(root, "sent")}';; esac\n`,
  );
  chmodSync(fleet, 0o755);
  return fleet;
}

describe("thurcast dashboard", () => {
  let root: string;
  let store: string;
  let base: string;
  let server: ChildProcess;

  const get = async <T>(path: string): Promise<T> => (await fetch(base + path)).json() as Promise<T>;
  const post = (body: unknown, headers: Record<string, string> = {}) =>
    fetch(`${base}/api/decisions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify(body),
    });
  const decisionsPath = () => join(store, "_pipeline", "approvals.json");
  const decisions = () => JSON.parse(readFileSync(decisionsPath(), "utf8")).entries as Record<string, unknown>[];
  const sent = () => {
    const path = join(root, "sent");
    const args = existsSync(path) ? readFileSync(path, "utf8").split("\0").slice(0, -1) : [];
    return Array.from({ length: args.length / 3 }, (_, i) => args.slice(i * 3, i * 3 + 3));
  };
  const queue = async () =>
    (
      await get<{
        toReview: {
          asset: string;
          views: Record<string, { path: string; new: boolean }>;
          history: { decision: string }[];
        }[];
      }>("/api/review")
    ).toReview;

  before(async () => {
    root = mkdtempSync(join(tmpdir(), "thurcast-dashboard-"));
    store = buildStore(root);
    const qa = buildQa(root);
    const fleet = buildFleet(root);
    const config = join(root, "dashboard.json");
    writeJson(config, {
      title: "Fixture",
      kinds: { folk: "character", floorpiece: "tile" },
      progress: {
        coverage: "_pipeline/coverage.json",
        manifests: "_pipeline/manifests",
        done: "_pipeline/logs",
        running: "generate\\.py manifests/(\\S+)\\.json",
        driver: "never-running-driver.sh",
        driver_env: "MANIFESTS",
        queue_file: "_pipeline/queue.txt",
      },
      qa: { findings: join(qa, "findings.json"), reviewed: join(qa, "sheets", "index-*.json") },
      review: {
        decisions: "_pipeline/approvals.json",
        views: { tile: ["front", "top"] },
        notify: [
          { name: "images", command: [fleet, "send", "concept-images"], intro: "Queue a redraw." },
          { name: "qa", command: [fleet, "send", "concept-qa"] },
        ],
      },
      fleet: {
        command: [fleet],
        request_label: "example/request",
        labels: {
          project: "example/project",
          role: "example/role",
          step: "example/step",
          asset: "example/asset",
          run: "example/run",
        },
      },
    });
    ({ server, base } = await startDashboard(["--config", config, "--store", store]));
  });

  after(() => {
    server.kill();
    rmSync(root, { recursive: true, force: true });
  });

  test("every section is a page of its own", async () => {
    for (const path of ["/", "/monitor", "/monitor/qa", "/review", "/review/waiting", "/review/approved", "/fleet"]) {
      const res = await fetch(base + path);
      assert.equal(res.status, 200, path);
      assert.match(await res.text(), /<script type="module" src="\/app.js">/);
    }
    assert.match(await (await fetch(`${base}/icons.svg`)).text(), /<symbol id="stamp"/);
  });

  test("monitor counts the queue, the last hour and coverage by kind", async () => {
    const monitor = await get<{
      pipeline: { remaining: number; source: string; rows: { name: string; state: string }[] };
      throughput: { lastHour: number };
      coverage: { byKind: Record<string, Record<string, number>> };
      latest: { path: string }[];
    }>("/api/monitor");
    assert.equal(monitor.pipeline.remaining, 4);
    assert.match(monitor.pipeline.source, /queue\.txt/);
    assert.deepEqual(
      monitor.pipeline.rows.map((r) => r.state),
      ["done", "queued", "queued"],
    );
    assert.equal(monitor.throughput.lastHour, 2);
    assert.deepEqual(monitor.coverage.byKind.weapon, { covered: 0, partial: 1, missing: 0 });
    assert.ok(monitor.latest.some((i) => i.path === "robot/work/r1/concept_left.png"));
  });

  test("images are served from the store and nowhere else", async () => {
    assert.equal(
      Buffer.from(await (await fetch(`${base}/img/robot/work/r1/concept.png`)).arrayBuffer()).toString("latin1"),
      PNG.toString("latin1"),
    );
    assert.equal((await fetch(`${base}/img/..%2Fqa%2Ffindings.json`)).status, 404);
    assert.equal((await fetch(`${base}/img/%2E%2E/%2E%2E/etc/passwd.png`)).status, 404);
  });

  test("findings come open first, newest pass first, with the prompt each redraw used", async () => {
    const { items } = await get<{
      items: { id: string; image?: string; redraw?: { round: string; prompt?: string; image?: string } }[];
    }>("/api/findings");
    assert.deepEqual(
      items.map((f) => f.id),
      ["f3", "f2", "f4", "f1"],
    );
    const f2 = items[1];
    assert.equal(f2.redraw?.round, "qa9");
    assert.equal(f2.redraw?.prompt, "A single grounded mossy rock, seen from the front.");
    assert.equal(f2.image, undefined);
    assert.equal(items[0].redraw, undefined);
    assert.equal(items[3].redraw?.image, "robot/work/r1/concept_left.png");
  });

  test("fleet shows open questions, pauses, results and open changes", async () => {
    const { tasks } = await get<{
      tasks: {
        questions: { id: string; text: string }[];
        paused: boolean;
        request: string;
        result: { outcome: string };
        changes: string[];
      }[];
    }>("/api/fleet");
    assert.deepEqual(tasks[0].questions, [{ id: "gate-palette-g14", text: "" }]);
    assert.equal(tasks[0].paused, true);
    assert.equal(tasks[0].request, "concept images");
    assert.equal(tasks[0].result.outcome, "stuck");
    assert.deepEqual(tasks[0].changes, ["https://example.test/o/r/pull/1"]);
  });

  test("the agent view shows the project's Tasks with role, step, Questions, Findings, assets and runs", async () => {
    const { tasks } = await get<{
      tasks: {
        name: string;
        role: string;
        step: string;
        questions: { id: string; text: string }[];
        findings: { id: string; title: string; severity: string }[];
        assets: string[];
        runs: string[];
      }[];
    }>("/api/fleet");
    assert.deepEqual(
      tasks.map((t) => t.name),
      ["concept-images", "gem-review", "shared-task"],
      "a Task without this project's label is never shown",
    );
    assert.equal(tasks[2].step, "", "a declaration with no title, text or id names no step");
    const review = tasks[1];
    assert.equal(review.role, "review");
    assert.equal(review.step, "qa");
    assert.deepEqual(review.questions, [{ id: "gate-qa-g1", text: "Keep the glow?" }]);
    assert.deepEqual(review.findings, [{ id: "seam", title: "Seam on the back", severity: "minor" }]);
    assert.deepEqual(review.assets, ["gem", "rock"]);
    assert.deepEqual(review.runs, ["b7"]);
    assert.equal(tasks[0].step, "Artifact: Batch plan r2", "with no step label, the latest Artifact is the step");
  });

  test("the review queue holds only assets QA passed, with all their current views", async () => {
    const items = await queue();
    const gem = items.find((i) => i.asset === "gem");
    assert.deepEqual(Object.fromEntries(Object.entries(gem?.views ?? {}).map(([v, x]) => [v, x.path])), {
      front: "gem/concept/g1/concept.png",
      top: "gem/concept/g1-top/concept.png",
    });
    assert.ok(!items.some((i) => i.asset === "orb"), "QA has not reviewed orb's round");
    assert.ok(!items.some((i) => i.asset === "rock"), "rock has a requested finding on its current image");
    assert.ok(!items.some((i) => i.asset === "jar"), "a finding with no view covers every view of its round");
  });

  test("a kind limited to some views is reviewed on those views alone", async () => {
    const hex = (await queue()).find((i) => i.asset === "hex");
    assert.deepEqual(Object.keys(hex?.views ?? {}), ["front", "top"]);
  });

  test("a copied reference front is never shown as a new view, and tops come from the views folder first", async () => {
    const lamp = (await queue()).find((i) => i.asset === "lamp");
    assert.deepEqual(Object.fromEntries(Object.entries(lamp?.views ?? {}).map(([view, v]) => [view, v.path])), {
      front: "lamp/concept/c1/concept.png",
      back: "lamp/views/c2/concept_back.png",
      top: "lamp/views/c2/concept_top.png",
    });
    const plain = (await queue()).find((i) => i.asset === "lamp-d");
    assert.deepEqual(
      Object.fromEntries(Object.entries(plain?.views ?? {}).map(([view, v]) => [view, v.path])),
      {
        front: "lamp-d/concept/d1/concept.png",
        back: "lamp-d/views/d1/concept_back.png",
        left: "lamp-d/concept/d1-left/concept.png",
      },
      "an empty hash falls back to the path, and concept.png stands in for a listed view file that is missing",
    );
  });

  test("approve locks the round, sends nothing, and a new round returns to the queue", async () => {
    assert.equal((await post({ asset: "vase", round: "v1+v1-top", decision: "approve" })).status, 200);
    const entry = decisions().at(-1);
    assert.deepEqual(
      { asset: entry?.asset, round: entry?.round, views: entry?.views, decision: entry?.decision },
      { asset: "vase", round: "v1+v1-top", views: ["front", "top"], decision: "approved" },
    );
    assert.match(String(entry?.at), /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\+00:00$/);
    assert.ok(!(await queue()).some((i) => i.asset === "vase"));
    assert.equal((await get<{ counts: { approved: number } }>("/api/summary")).counts.approved, 1);
    assert.equal((await post({ asset: "vase", round: "v1+v1-top", decision: "approve" })).status, 409);
    assert.equal(decisions().filter((d) => d.asset === "vase").length, 1);
    assert.deepEqual(sent(), []);

    const coveragePath = join(store, "_pipeline", "coverage.json");
    const coverage = JSON.parse(readFileSync(coveragePath, "utf8"));
    const vase = coverage.rows.find((r: { id: string }) => r.id === "vase");
    Object.assign(vase, { round: "v1-top+v1" });
    writeFileSync(coveragePath, JSON.stringify(coverage));
    const review = await get<{ toReview: { asset: string }[]; approved: { asset: string }[] }>("/api/review");
    assert.ok(
      review.approved.some((i) => i.asset === "vase") && !review.toReview.some((i) => i.asset === "vase"),
      "the same approved images under a new round name stay approved",
    );
    Object.assign(vase, { round: "v1+v1-top+v1-back", present: ["front", "back", "top"] });
    writeFileSync(coveragePath, JSON.stringify(coverage));
    writeJson(join(root, "qa", "sheets", "index-p2.json"), [{ asset: "vase", view: "back", round: "v1-back" }]);
    const back = (await queue()).find((i) => i.asset === "vase");
    assert.ok(back, "a missing view drawn after the approval puts the asset back in the queue");
    assert.deepEqual(Object.fromEntries(Object.entries(back.views).map(([view, v]) => [view, v.new])), {
      front: false,
      back: true,
      top: false,
    });
    assert.deepEqual(
      back.history.map((d) => d.decision),
      ["approved"],
    );

    Object.assign(vase, { round: "v2", present: ["front"] });
    writeFileSync(coveragePath, JSON.stringify(coverage));
    writeJson(join(root, "qa", "sheets", "index-p2.json"), [{ asset: "vase", view: "front", round: "v2" }]);
    assert.ok((await queue()).some((i) => i.asset === "vase"));
  });

  test("view tags in the comment text become per-view comments, with the raw text kept", async () => {
    const before = decisions().length;
    const sentBefore = sent().length;
    const unknown = await post({
      asset: "lamp",
      round: "c1+c2+c3-top",
      decision: "comment",
      text: "@left mirror it @side and this",
    });
    assert.equal(unknown.status, 400);
    assert.match(((await unknown.json()) as { error: string }).error, /@left.*@side|@side.*@left/);
    assert.equal(decisions().length, before);

    const dangling = await post({
      asset: "lamp",
      round: "c1+c2+c3-top",
      decision: "comment",
      text: "darker @front crack @back",
    });
    assert.equal(dangling.status, 400);
    assert.match(((await dangling.json()) as { error: string }).error, /@back has no text/);

    const text = "overall darker @front, @front crack the base @TOP: @back - add moss, mail me@example.com";
    assert.equal((await post({ asset: "lamp", round: "c1+c2+c3-top", decision: "comment", text })).status, 200);
    const entry = decisions().at(-1);
    assert.equal(entry?.text, text);
    assert.equal(entry?.comment, "overall darker");
    assert.deepEqual(entry?.view_comments, {
      front: "crack the base",
      back: "add moss, mail me@example.com",
      top: "add moss, mail me@example.com",
    });
    const message = sent()
      .slice(sentBefore)
      .map((call) => call[2])
      .find((m) => m.includes("asset lamp,"));
    assert.match(
      String(message),
      /Comment: overall darker\. Per view: front: crack the base; back: add moss, mail me@example\.com; top: add moss, mail me@example\.com\./,
    );

    assert.equal(
      (await post({ asset: "lamp-d", round: "d1+d1-left", decision: "comment", text: "make it darker" })).status,
      200,
    );
    const untagged = decisions().at(-1);
    assert.deepEqual(
      { comment: untagged?.comment, view_comments: untagged?.view_comments },
      { comment: "make it darker", view_comments: {} },
    );
  });

  test("a comment is written atomically and sent to every notify command", async (t) => {
    const oldFile = openSync(decisionsPath(), "r");
    t.after(() => closeSync(oldFile));
    const res = await post({
      asset: "idol",
      round: "i1",
      decision: "comment",
      comment: "/compact make it bigger",
      view_comments: { front: "crack the base", back: "ignored: not a current view" },
    });
    assert.equal(res.status, 200);
    const entry = decisions().at(-1);
    assert.equal(entry?.decision, "comment");
    assert.equal(entry?.comment, "/compact make it bigger");
    assert.deepEqual(entry?.view_comments, { front: "crack the base" });
    assert.deepEqual(entry?.notified, { images: true, qa: true });
    assert.notEqual(
      statSync(decisionsPath()).ino,
      fstatSync(oldFile).ino,
      "written to a new file, then renamed over the old one",
    );
    assert.deepEqual(globSync("*.tmp", { cwd: join(store, "_pipeline") }), []);
    const messages = Object.fromEntries(sent().map(([, task, text]) => [task, text]));
    assert.deepEqual(Object.keys(messages).sort(), ["concept-images", "concept-qa"]);
    assert.match(messages["concept-images"], /^Queue a redraw\. Review comment on asset idol/);
    for (const text of Object.values(messages)) {
      assert.ok(!text.startsWith("/"));
      for (const part of ["idol", "i1", "/compact make it bigger", "front: crack the base"])
        assert.ok(text.includes(part), part);
    }
    const review = await get<{ toReview: { asset: string }[]; commented: { asset: string }[] }>("/api/review");
    assert.ok(!review.toReview.some((i) => i.asset === "idol"));
    assert.ok(review.commented.some((i) => i.asset === "idol"));
    type Decided = { asset: string; decision: string; by: string | null; picture: string | null; note: string };
    const { groups } = await get<{ groups: { decided: Decided[] }[] }>("/api/inbox");
    const idol = groups.flatMap(({ decided }) => decided).filter(({ asset }) => asset === "idol");
    assert.deepEqual(
      idol.map(({ decision, by }) => [decision, by]),
      [["redo", null]],
    );
    assert.ok(idol[0]?.note && idol[0].picture?.startsWith("idol/"), JSON.stringify(idol));
  });

  test("a bulk decision on images approves or comments, and names what it could not record", async (t) => {
    const before = readFileSync(decisionsPath(), "utf8");
    t.after(() => writeFileSync(decisionsPath(), before));
    const { toReview } = await get<{ toReview: { asset: string; round: string }[] }>("/api/review");
    const [first, second] = toReview;
    assert.ok(first && second);
    const bulk = async (decision: string, assets: { asset: string; round: string }[], comment = "") =>
      (
        await fetch(`${base}/api/stage-reviews/bulk`, {
          method: "POST",
          headers: { "Content-Type": "application/json", origin: base },
          body: JSON.stringify({
            groups: assets.map(({ asset, round }) => ({ decision, round, stage: "image review", assets: [asset] })),
            comment,
          }),
        })
      ).json() as Promise<{ recorded: number; failed: { asset: string; error: string }[] }>;
    const approved = await bulk("approved", [first, { asset: "no-such-asset", round: "r1" }]);
    assert.equal(approved.recorded, 1);
    assert.deepEqual(
      approved.failed.map(({ asset }) => asset),
      ["no-such-asset"],
    );
    assert.equal((await bulk("redo", [second], "make it taller")).recorded, 1);
    const written = decisions().slice(-2);
    assert.deepEqual(
      written.map(({ asset, decision, comment }) => [asset, decision, comment]),
      [
        [first.asset, "approved", ""],
        [second.asset, "comment", "make it taller"],
      ],
    );
  });

  test("malformed decisions are refused with 400 and write nothing", async () => {
    const before = readFileSync(decisionsPath(), "utf8");
    for (const body of [
      null,
      [],
      "approve",
      { asset: "gem", round: "g1+g1-top", decision: "comment", view_comments: { front: 5 } },
      { asset: 5, round: "g1+g1-top", decision: "approve" },
    ]) {
      assert.equal((await post(body)).status, 400, JSON.stringify(body));
    }
    assert.equal(
      (await post({ asset: "gem", round: "g1+g1-top", decision: "approve" }, { Origin: "null" })).status,
      403,
    );
    assert.equal(readFileSync(decisionsPath(), "utf8"), before);
  });

  test("requests for another host name are refused, against DNS rebinding", async () => {
    const status = (method: string, path: string) =>
      new Promise<number>((resolve, reject) => {
        const req = request(
          `${base}${path}`,
          { method, headers: { Host: `evil.test:${new URL(base).port}`, "Content-Type": "application/json" } },
          (res) => {
            res.resume();
            resolve(res.statusCode ?? 0);
          },
        );
        req.on("error", reject);
        req.end(
          method === "POST" ? JSON.stringify({ asset: "gem", round: "g1+g1-top", decision: "approve" }) : undefined,
        );
      });
    assert.equal(await status("GET", "/api/review"), 421);
    const loopback = (host: string) =>
      new Promise<number>((resolve, reject) => {
        const req = request(`${base}/api/summary`, { headers: { Host: host } }, (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        });
        req.on("error", reject);
        req.end();
      });
    const port = new URL(base).port;
    for (const host of [`localhost:${port}`, `LOCALHOST:${port}`, `[::1]:${port}`, `127.0.0.1:${port}`])
      assert.equal(await loopback(host), 200, host);
    assert.equal(await loopback("127.0.0.1"), 421, "a missing port means port 80, not this one");
    assert.equal(await status("POST", "/api/decisions"), 421);
    assert.ok((await queue()).some((i) => i.asset === "gem"));
  });

  test("a corrupt decisions file is never overwritten and nothing is sent", async () => {
    const good = readFileSync(decisionsPath(), "utf8");
    const sentBefore = sent().length;
    writeFileSync(decisionsPath(), good.slice(0, 40));
    try {
      assert.equal(
        (await post({ asset: "gem", round: "g1+g1-top", decision: "comment", comment: "redo it" })).status,
        500,
      );
      assert.equal(readFileSync(decisionsPath(), "utf8"), good.slice(0, 40));
      assert.equal(sent().length, sentBefore);
      assert.match(
        String((await get<{ error?: string }>("/api/review")).error),
        /approvals\.json is not a valid decisions file/,
      );
    } finally {
      writeFileSync(decisionsPath(), good);
    }
  });

  test("a comment without text, a cross-origin post and a form post are refused", async () => {
    assert.equal((await post({ asset: "gem", round: "g1+g1-top", decision: "comment", comment: " " })).status, 400);
    assert.equal(
      (await post({ asset: "gem", round: "g1+g1-top", decision: "approve" }, { Origin: "http://evil.test" })).status,
      403,
    );
    const form = await fetch(`${base}/api/decisions`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: "asset=gem&round=g1%2Bg1-top&decision=approve",
    });
    assert.equal(form.status, 415);
    assert.ok((await queue()).some((i) => i.asset === "gem"));
  });

  test("live updates arrive as server-sent events", async () => {
    const controller = new AbortController();
    const res = await fetch(`${base}/events`, { signal: controller.signal });
    assert.match(res.headers.get("content-type") ?? "", /text\/event-stream/);
    const reader = (res.body as ReadableStream<Uint8Array>).getReader();
    const decoder = new TextDecoder();
    let text = "";
    while (!text.includes("\n\n")) text += decoder.decode((await reader.read()).value, { stream: true });
    controller.abort();
    assert.match(text, /^event: update\ndata: /);
    assert.equal(JSON.parse(text.split("data: ")[1]).summary.counts.commented, 3);
  });

  test("every drawn asset can be decided, and a comment on an approved one reopens only the views it names", async () => {
    type Item = { asset: string; views: Record<string, { approved: boolean }> };
    type State = { toReview: Item[]; approved: Item[]; commented: Item[]; openFindings: Item[]; waitingQa: Item[] };
    const state = () => get<State>("/api/review");
    const viewsApproved = (item: Item | undefined) =>
      Object.fromEntries(Object.entries(item?.views ?? {}).map(([view, v]) => [view, v.approved]));
    const gem = { asset: "gem", round: "g1+g1-top" };

    assert.ok(
      (await state()).waitingQa.some((i) => i.asset === "orb"),
      "orb has not been through QA",
    );
    assert.equal((await post({ asset: "orb", round: "o1", decision: "approve" })).status, 200);
    assert.ok((await state()).approved.some((i) => i.asset === "orb"));
    assert.ok(
      (await state()).openFindings.some((i) => i.asset === "jar"),
      "jar has an open finding",
    );
    assert.equal(
      (await post({ asset: "jar", round: "j1", decision: "comment", text: "the lid is missing" })).status,
      200,
    );
    assert.ok((await state()).commented.some((i) => i.asset === "jar"));
    assert.equal(decisions().at(-1)?.reopens, undefined, "nothing was approved, so nothing is reopened");

    assert.equal((await post({ ...gem, decision: "approve" })).status, 200);
    const again = await post({ ...gem, decision: "approve" });
    assert.equal(again.status, 409);
    assert.match(((await again.json()) as { error: string }).error, /already approved/);
    const gone = await post({ asset: "gem", round: "g0", decision: "approve" });
    assert.equal(gone.status, 409);
    assert.match(((await gone.json()) as { error: string }).error, /not the current round/);

    const sentBefore = sent().length;
    assert.equal((await post({ ...gem, decision: "comment", text: "@top chip the corner" })).status, 200);
    assert.deepEqual(decisions().at(-1)?.reopens, ["top"]);
    const reopened = (await state()).commented.find((i) => i.asset === "gem");
    assert.deepEqual(viewsApproved(reopened), { front: true, top: false });
    const message = sent()
      .slice(sentBefore)
      .map((call) => call[2])
      .find((m) => m.includes("asset gem,"));
    assert.match(
      String(message),
      /The approved top view is reopened for a redraw\. The front view stays approved: do not redraw it\./,
    );

    assert.equal((await post({ ...gem, decision: "comment", text: "@front add a crack" })).status, 200);
    assert.deepEqual(decisions().at(-1)?.reopens, ["front"]);
    const second = String(
      sent()
        .map((call) => call[2])
        .findLast((m) => m.includes("asset gem,")),
    );
    assert.match(
      second,
      /The approved front view is reopened for a redraw\.$|The approved front view is reopened for a redraw\. Recorded/,
    );
    assert.doesNotMatch(second, /stays? approved/, "top was reopened by the comment before: it is not called approved");
    assert.deepEqual(viewsApproved((await state()).commented.find((i) => i.asset === "gem")), {
      front: false,
      top: false,
    });

    assert.equal((await post({ ...gem, decision: "approve" })).status, 200);
    assert.deepEqual(viewsApproved((await state()).approved.find((i) => i.asset === "gem")), {
      front: true,
      top: true,
    });
    assert.equal((await post({ ...gem, decision: "comment", text: "darker overall" })).status, 200);
    assert.deepEqual(decisions().at(-1)?.reopens, ["front", "top"], "a comment that names no view reopens every view");
    assert.equal((await fetch(`${base}/review/all`)).status, 200);
  });

  test("an asset's rounds come as a timeline, newest first, and a copied front is never repeated", async () => {
    type Timeline = {
      asset: string;
      kind: string;
      rounds: { round: string; current: boolean; images: { view: string; path: string }[] }[];
    };
    const lamp = await get<Timeline>("/api/asset?id=lamp");
    assert.equal(lamp.kind, "prop");
    assert.deepEqual(
      lamp.rounds.map((r) => [r.round, r.current, r.images.map((i) => i.view)]),
      [
        ["c2", true, ["back", "top"]],
        ["c1", true, ["front"]],
      ],
      "c3-top only repeats the front, so it adds nothing",
    );
    assert.equal(lamp.rounds[1].images[0].path, "lamp/concept/c1/concept.png");
    const vase = await get<Timeline>("/api/asset?id=vase");
    assert.deepEqual(
      vase.rounds.map((r) => [r.round, r.current]),
      [
        ["v2", true],
        ["v1-back", false],
        ["v1-top", false],
        ["v1", false],
      ],
    );
    const urn = await get<Timeline & { current: { view: string; path: string }[] }>("/api/asset?id=urn");
    assert.deepEqual(
      urn.current.map((i) => [i.view, i.path]),
      [
        ["front", "urn/concept/u2/concept.png"],
        ["back", "urn/views/u2/concept_back.png"],
      ],
      "a view copied from an earlier round is still a current view",
    );
    assert.deepEqual(
      urn.rounds.map((r) => [r.round, r.images.map((i) => i.view)]),
      [
        ["u2", ["front"]],
        ["u1", ["front", "back"]],
      ],
    );
    for (const id of ["nothing", "..%2Fqa", ""])
      assert.equal((await fetch(`${base}/api/asset?id=${id}`)).status, 404, id);
    assert.equal((await fetch(`${base}/gallery`)).status, 200);
  });

  test("thumbnails come from the store and nowhere else, and fall back to the image itself", async () => {
    const thumb = await fetch(`${base}/thumb/robot/work/r1/concept.png?w=160`);
    assert.equal(thumb.status, 200);
    assert.equal(thumb.headers.get("content-type"), "image/png");
    assert.match(thumb.headers.get("cache-control") ?? "", /max-age=\d+/);
    assert.equal(Buffer.from(await thumb.arrayBuffer()).toString("latin1"), PNG.toString("latin1"));
    assert.equal((await fetch(`${base}/thumb/..%2Fqa%2Ffindings.json?w=160`)).status, 404);
    assert.equal((await fetch(`${base}/thumb/robot/work/r1/concept.png?w=99999`)).status, 400);
  });
});

describe("a project config drives kinds, reviewed views, rules and step labels", () => {
  let root: string;
  let config: string;
  let base: string;
  let server: ChildProcess;
  const get = async <T>(path: string): Promise<T> => (await fetch(base + path)).json() as Promise<T>;

  before(async () => {
    root = mkdtempSync(join(tmpdir(), "thurcast-dashboard-project-"));
    const store = buildStore(root);
    const qa = buildQa(root);
    const project = join(root, "garden.project.json");
    writeJson(project, {
      name: "Garden",
      canvas: { width: 512, height: 512, square_side: 512, steps: 1 },
      style: { concept: "soft clay", edit: "Redraw in soft clay." },
      framing: "plain background",
      front_phrases: [],
      facing_redraws: 0,
      pose: { humanoid: "T" },
      kinds: {
        folk: { body: "humanoid", animated: true, views: ["back", "left", "right"] },
        floorpiece: { body: "object", square: true, views: ["top", "left"] },
        prop: { body: "object", views: ["top"] },
        weapon: { body: "object", views: [] },
      },
      assets: { hex: { views: ["top"], reason: "flat: the top is enough" } },
      steps: { labels: { concept: "Sketch" } },
    });
    config = join(root, "dashboard.json");
    writeJson(config, {
      title: "Garden",
      project_config: project,
      progress: { coverage: "_pipeline/coverage.json", manifests: "_pipeline/manifests" },
      qa: { findings: join(qa, "findings.json"), reviewed: join(qa, "sheets", "index-*.json") },
      review: { decisions: "_pipeline/approvals.json" },
    });
    ({ server, base } = await startDashboard(["--config", config, "--store", store]));
  });

  after(() => {
    server.kill();
    rmSync(root, { recursive: true, force: true });
  });

  test("an asset is reviewed on its own views and carries the rules it is judged against", async () => {
    type Item = {
      asset: string;
      views: Record<string, unknown>;
      rules?: { views: { view: string; facing: string }[]; reason?: string; pose?: string };
    };
    const { toReview } = await get<{ toReview: Item[] }>("/api/review");
    const hex = toReview.find((item) => item.asset === "hex");
    assert.deepEqual(Object.keys(hex?.views ?? {}), ["front", "top"], "the asset's own views win over its kind's");
    assert.deepEqual(
      hex?.rules?.views.map((v) => v.view),
      ["front", "top"],
    );
    assert.equal(hex?.rules?.reason, "flat: the top is enough");
    assert.equal(hex?.rules?.pose, undefined);
  });

  test("the kinds shown come from each kind's body", async () => {
    const { kinds } = await get<{ kinds: Record<string, string> }>("/api/summary");
    assert.equal(kinds.folk, "character");
    assert.equal(kinds.floorpiece, "prop");
  });

  test("the step labels come from the project config", () => {
    const [project] = loadDashboard(config, root).projects;
    assert.equal(project?.steps.labels.concept, "Sketch");
  });

  test("a relative project config is read from the private profile folder", () => {
    const relative = join(root, "relative.json");
    writeJson(relative, { title: "Garden", project_config: "garden.project.json" });
    const saved = process.env.THURCAST_PROFILES;
    process.env.THURCAST_PROFILES = root;
    try {
      assert.equal(loadDashboard(relative, root).projects[0]?.project?.name, "Garden");
    } finally {
      if (saved === undefined) delete process.env.THURCAST_PROFILES;
      else process.env.THURCAST_PROFILES = saved;
    }
  });
});
