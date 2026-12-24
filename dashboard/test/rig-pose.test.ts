import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, describe, test } from "node:test";
import { startDashboard } from "./dashboard-server.ts";

const writeJson = (path: string, data: unknown) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(data));
};

type Item = {
  asset: string;
  round: string;
  role?: string;
  views: Record<string, { path: string; approved: boolean }>;
  last?: { decision: string };
  history: { round: string }[];
  rules?: { rig_pose?: { views: { view: string }[]; against: string[] } };
};
type Review = { approved: Item[]; rigPose: Item[] };

function buildStore(root: string): string {
  const store = join(root, "store");
  writeJson(join(store, "_pipeline", "coverage.json"), {
    total: 1,
    covered: 1,
    partial: 0,
    missing: 0,
    rows: [
      { id: "tom", kind: "gnome", status: "covered", round: "c1", present: ["front", "left"] },
      { id: "ann", kind: "gnome", status: "covered", round: "c1", present: ["front"] },
    ],
  });
  const files: Record<string, Record<string, string>> = {
    c1: { "concept/c1/concept.png": "sha-concept", "concept/c1/concept_left.png": "sha-concept-left" },
    rp1: { "rig-pose/rp1/rig_pose.png": "sha-rig", "rig-pose/rp1/rig_pose_left.png": "sha-rig-left" },
  };
  for (const [path, sha] of Object.values(files).flatMap((named) => Object.entries(named))) {
    mkdirSync(dirname(join(store, "tom", path)), { recursive: true });
    writeFileSync(join(store, "tom", path), sha);
  }
  for (const path of ["concept/c1/concept.png", "rig-pose/rp1/rig_pose.png"]) {
    mkdirSync(dirname(join(store, "ann", path)), { recursive: true });
    writeFileSync(join(store, "ann", path), path);
  }
  writeJson(join(store, "ann", "manifest.json"), {
    rounds: {
      c1: { stages: { concept: { files: { "concept/c1/concept.png": "sha-ann" } } } },
      rp1: { stages: { "rig-pose": { files: { "rig-pose/rp1/rig_pose.png": "sha-ann-rig" } } } },
    },
  });
  writeJson(join(store, "tom", "manifest.json"), {
    rounds: {
      c1: { stages: { concept: { files: files.c1 } } },
      rp1: { stages: { "rig-pose": { files: files.rp1 } } },
    },
  });
  writeJson(join(store, "_pipeline", "approvals.json"), {
    version: 1,
    entries: [
      {
        asset: "tom",
        round: "c1",
        views: ["front", "left"],
        decision: "approved",
        comment: "",
        view_comments: {},
        at: "2026-12-01T10:00:00+00:00",
      },
    ],
  });
  return store;
}

describe("a rig-pose image sits beside the approved concept and is reviewed on its own", () => {
  let root: string;
  let store: string;
  let base: string;
  let server: ChildProcess;
  const review = async () => (await (await fetch(`${base}/p/garden/api/review`)).json()) as Review;
  const decide = (body: unknown) =>
    fetch(`${base}/p/garden/api/decisions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });

  before(async () => {
    root = mkdtempSync(join(tmpdir(), "thurcast-rig-pose-"));
    store = buildStore(root);
    const project = join(root, "garden.project.json");
    writeJson(project, {
      name: "Garden",
      canvas: { width: 512, height: 512, square_side: 512, steps: 1 },
      style: { concept: "soft clay", edit: "Redraw in soft clay." },
      framing: "plain background",
      front_phrases: [],
      facing_redraws: 0,
      pose: { humanoid: "A" },
      kinds: { gnome: { body: "humanoid", animated: true, views: ["left"] } },
    });
    const config = join(root, "dashboard.json");
    writeJson(config, {
      projects: [
        {
          id: "garden",
          name: "Garden",
          store,
          project_config: project,
          progress: { coverage: "_pipeline/coverage.json" },
          review: { decisions: "_pipeline/approvals.json" },
        },
      ],
    });
    ({ server, base } = await startDashboard([], { env: { ...process.env, THURCAST_DASHBOARD_CONFIG: config } }));
  });

  after(() => {
    server.kill();
    rmSync(root, { recursive: true, force: true });
  });

  test("the approved concept keeps its own images, and the rig-pose images form an item of their own", async () => {
    const state = await review();
    const concept = state.approved.find((item) => item.asset === "tom");
    assert.deepEqual(
      Object.values(concept?.views ?? {}).map((view) => view.path),
      ["tom/concept/c1/concept.png", "tom/concept/c1/concept_left.png"],
    );
    const rig = state.rigPose.find((item) => item.asset === "tom");
    assert.equal(rig?.role, "rig-pose");
    assert.equal(rig?.round, "rig-pose:c1:rp1");
    assert.deepEqual(
      Object.entries(rig?.views ?? {}).map(([view, image]) => [view, image.path, image.approved]),
      [
        ["front", "tom/rig-pose/rp1/rig_pose.png", false],
        ["left", "tom/rig-pose/rp1/rig_pose_left.png", false],
      ],
    );
    assert.deepEqual(
      rig?.rules?.rig_pose?.views.map((view) => view.view),
      ["front", "left"],
    );
    assert.match(rig?.rules?.rig_pose?.against.join(" ") ?? "", /approved concept/);
  });

  test("approving the rig-pose images leaves the concept's approval as it was", async () => {
    assert.equal((await decide({ asset: "tom", round: "rig-pose:c1:rp1", decision: "approve" })).status, 200);
    const state = await review();
    const rig = state.rigPose.find((item) => item.asset === "tom");
    assert.equal(rig?.last?.decision, "approved");
    assert.ok(Object.values(rig?.views ?? {}).every((view) => view.approved));
    const concept = state.approved.find((item) => item.asset === "tom");
    assert.ok(concept, "the concept is still approved");
    assert.ok(concept.history.every((decision) => !decision.round.startsWith("rig-pose:")));
    assert.equal((await decide({ asset: "tom", round: "rig-pose:c1:rp1", decision: "approve" })).status, 409);
    const entries = JSON.parse(readFileSync(join(store, "_pipeline", "approvals.json"), "utf8")).entries;
    assert.deepEqual(
      entries.map((entry: { round: string }) => entry.round),
      ["c1", "rig-pose:c1:rp1"],
    );
  });

  test("a rig-pose image is not approved before its concept is", async () => {
    const refused = await decide({ asset: "ann", round: "rig-pose:c1:rp1", decision: "approve" });
    assert.equal(refused.status, 409);
    assert.match(((await refused.json()) as { error: string }).error, /approve the concept of ann first/);
  });

  test("a comment on the rig-pose images reopens them and not the concept", async () => {
    assert.equal(
      (await decide({ asset: "tom", round: "rig-pose:c1:rp1", decision: "comment", comment: "arms too low" })).status,
      200,
    );
    const state = await review();
    assert.equal(state.rigPose.find((item) => item.asset === "tom")?.last?.decision, "comment");
    assert.ok(state.approved.find((item) => item.asset === "tom"));
    const summary = (await (await fetch(`${base}/p/garden/api/summary`)).json()) as {
      counts: { rigPoseToReview: number };
    };
    assert.equal(summary.counts.rigPoseToReview, 1, "only ann waits: a commented rig pose waits for its redraw");
  });

  test("a redrawn rig pose comes back with the comment and the pictures it was made on", async () => {
    const redrawn = "rig-pose/rp2/rig_pose.png";
    mkdirSync(dirname(join(store, "tom", redrawn)), { recursive: true });
    writeFileSync(join(store, "tom", redrawn), "sha-rig-2");
    const manifest = JSON.parse(readFileSync(join(store, "tom", "manifest.json"), "utf8"));
    manifest.rounds.rp2 = { stages: { "rig-pose": { files: { [redrawn]: "sha-rig-2" } } } };
    writeJson(join(store, "tom", "manifest.json"), manifest);
    const { groups } = (await (await fetch(`${base}/p/garden/api/inbox`)).json()) as {
      groups: { items: { asset: string; earlier?: object }[] }[];
    };
    assert.deepEqual(groups.flatMap(({ items }) => items).find(({ asset }) => asset === "tom")?.earlier, {
      round: "rig-pose:c1:rp1",
      note: "arms too low",
      pictures: ["tom/rig-pose/rp1/rig_pose.png", "tom/rig-pose/rp1/rig_pose_left.png"],
    });
  });
});
