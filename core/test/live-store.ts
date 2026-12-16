import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { makeTempDir } from "./fixture-store.ts";

const SHA = "a".repeat(64);
const MINUTE = 60_000;
export const NOW = Date.parse("2026-12-16T12:00:00Z");
export const at = (minutesAgo: number) => new Date(NOW - minutesAgo * MINUTE).toISOString();

function write(path: string, content: unknown) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, typeof content === "string" ? content : JSON.stringify(content));
}

const v1Stage = (files: Record<string, string>) => ({
  status: "done",
  prompt: "a made-up prop",
  seed: 1,
  model: "fixture-model",
  model_revision: null,
  params: {},
  metrics: {},
  assetgen_commit: null,
  files,
});

const batchManifest = (round: string, ids: string[], withViews: string[] = []) => ({
  round,
  profile: "generic",
  model: "fixture-model",
  assets: ids.map((id) => ({
    id,
    kind: "prop",
    seed: 1,
    description: `a ${id}`,
    views: withViews.includes(id) ? ["back"] : [],
  })),
});

export function liveStore(): { store: string; findings: string; reviewed: string } {
  const root = makeTempDir();
  const store = join(root, "store");
  const pipeline = join(store, "_pipeline");
  write(join(pipeline, "manifests", "first.json"), batchManifest("first", ["lantern", "crate", "barrel"], ["lantern"]));
  write(join(pipeline, "manifests", "glow-fix.json"), batchManifest("glow-fix", ["lantern"]));
  write(join(pipeline, "logs", "first.log"), "first batch\n");
  write(join(pipeline, "logs", "glow-fix.log"), "finished\n");
  write(join(pipeline, "logs", "glow-fix.done"), "");
  write(join(pipeline, "logs", "batch-first-concept-0.log"), "drawing lantern\ndrawing crate\n");
  write(join(pipeline, "approvals.json"), {
    version: 1,
    entries: [
      {
        asset: "lantern",
        round: "glow-fix",
        views: ["front"],
        decision: "approved",
        comment: "",
        view_comments: {},
        at: at(5),
      },
    ],
  });
  write(join(store, "lantern", "manifest.json"), {
    project: "Fixture",
    id: "lantern",
    kind: "prop",
    rounds: {
      first: {
        label: "first",
        user_prompt: "",
        profile: "generic",
        stages: { concept: v1Stage({ "concept/first/concept.png": SHA }) },
      },
      "glow-fix": {
        label: "glow-fix",
        user_prompt: "",
        profile: "generic",
        stages: { concept: v1Stage({ "concept/glow-fix/concept.png": SHA }) },
      },
    },
  });
  write(join(store, "lantern", "concept", "first", "concept.png"), "png");
  write(join(store, "lantern", "work", "first", "asset.json"), {
    prompt: "a lantern",
    stages: {
      concept: {
        status: "done",
        metrics: { peak_vram_gib: 2 },
        seconds: 4,
        finished: "2026-12-16T11:50:04",
        started_at: at(10),
        ended_at: at(9),
        params: {},
      },
      views: { status: "pending", started_at: at(1) },
    },
  });
  write(join(store, "lantern", "work", "glow-fix", "asset.json"), {
    prompt: "a lantern with a softer glow",
    stages: {
      concept: { status: "done", metrics: {}, seconds: 30, finished: "2026-12-16T11:55:00", params: {} },
    },
  });
  write(join(store, "crate", "work", "first", "asset.json"), {
    prompt: "a crate",
    stages: {
      concept: {
        status: "failed",
        metrics: { error: "RuntimeError: out of memory" },
        seconds: 0,
        started_at: at(8),
        ended_at: at(7),
      },
    },
  });
  const findings = join(root, "qa", "findings.json");
  write(findings, [
    {
      id: "lantern-glow",
      asset: "lantern",
      round: "first",
      severity: "major",
      status: "open",
      what: "the glow spills past the frame",
      queued_as: "glow-fix",
    },
  ]);
  const reviewed = join(root, "qa", "reviewed", "index-*.json");
  write(join(root, "qa", "reviewed", "index-1.json"), [
    { asset: "lantern", round: "glow-fix", file: "lantern/concept/glow-fix/concept.png" },
  ]);
  return { store, findings, reviewed };
}
