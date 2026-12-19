import { createHash } from "node:crypto";
import { chmodSync, linkSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const sha256 = (bytes: string) => createHash("sha256").update(bytes).digest("hex");

export const IMAGES = {
  heroConcept: "hero concept image bytes",
  heroBack: "hero back view image bytes",
  crateConcept: "crate concept image bytes",
};

function write(path: string, content: string) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

function link(from: string, to: string) {
  mkdirSync(dirname(to), { recursive: true });
  linkSync(from, to);
}

const json = (value: unknown) => JSON.stringify(value, null, 1);

export function heroManifest() {
  const stage = (files: Record<string, string>, prompt: string | string[]) => ({
    status: "done",
    prompt,
    seed: 7,
    model: "flux2-klein-4b",
    model_revision: "e7b7dc27f91deacad38e78976d1f2b499d76a294",
    params: { width: 768, steps: 4 },
    metrics: { peak_vram_gib: 2.79 },
    assetgen_commit: null,
    files,
  });
  return {
    project: "Fixture",
    id: "hero",
    kind: "character",
    rounds: {
      full: {
        label: "first round",
        user_prompt: "a hero",
        profile: "example-dark",
        stages: {
          concept: stage({ "concept/full/concept.png": sha256(IMAGES.heroConcept) }, "a hero, dark"),
          views: stage({ "views/full/concept_back.png": sha256(IMAGES.heroBack) }, ["the back"]),
        },
      },
    },
  };
}

export function crateManifest() {
  return {
    version: 2,
    project: "Fixture",
    id: "crate",
    kind: "prop",
    rounds: {
      r1: {
        created_at: "2026-12-15T10:00:00+00:00",
        stages: {
          concept: {
            state: "approved",
            job_key: sha256("crate r1 concept job"),
            inputs: {},
            params: { width: 1024 },
            tool: { name: "klein", version: "1.0.0" },
            image: `sha256:${sha256("worker image")}`,
            outputs: { "concept/r1/concept.png": sha256(IMAGES.crateConcept) },
            metrics: { seconds: 4.2 },
            provenance: {
              model_revision: "e7b7dc27f91deacad38e78976d1f2b499d76a294",
              tool_versions: { diffusers: "0.36.0" },
              seed: 11,
              assetgen_commit: "00d5050",
            },
          },
        },
      },
    },
  };
}

export function approvals() {
  const entry = (asset: string, decision: string, at: string, more: object = {}) => ({
    asset,
    round: "full",
    views: ["front", "back"],
    decision,
    comment: "",
    view_comments: {},
    at,
    ...more,
  });
  return {
    version: 1,
    entries: [
      entry("hero", "comment", "2026-12-15T10:00:00+00:00", {
        comment: "@back too dark",
        view_comments: { back: "too dark" },
        text: "@back too dark",
        notified: { "concept-images": true },
      }),
      entry("hero", "approved", "2026-12-15T11:00:00+00:00"),
    ],
  };
}

export function coverage() {
  return {
    total: 2,
    covered: 1,
    partial: 1,
    missing: 0,
    review: { approved: 1, "to review": 1 },
    rows: [
      {
        id: "hero",
        kind: "character",
        expected: ["front", "back"],
        present: ["back", "front"],
        round: "full",
        status: "covered",
        review: "approved",
        approved_views: ["front", "back"],
      },
      { id: "crate", kind: "prop", present: ["front"], round: "r1", status: "partial" },
    ],
    exceptions: [{ what: "fonts", reason: "not images" }],
  };
}

function removeEvenIfReadOnly(dir: string) {
  for (const path of [dir, ...readdirSync(dir, { recursive: true, encoding: "utf8" }).map((p) => join(dir, p))]) {
    if (statSync(path, { throwIfNoEntry: false })?.isDirectory()) chmodSync(path, 0o755);
  }
  rmSync(dir, { recursive: true, force: true });
}

const tempDirs: string[] = [];
process.on("exit", () => tempDirs.forEach(removeEvenIfReadOnly));

export function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "assetsmith-test-"));
  tempDirs.push(dir);
  return dir;
}

export function makeStore(): string {
  const store = makeTempDir();
  write(join(store, "hero", "work", "full", "concept.png"), IMAGES.heroConcept);
  write(join(store, "hero", "work", "full", "concept_back.png"), IMAGES.heroBack);
  link(join(store, "hero", "work", "full", "concept.png"), join(store, "hero", "concept", "full", "concept.png"));
  link(
    join(store, "hero", "work", "full", "concept_back.png"),
    join(store, "hero", "views", "full", "concept_back.png"),
  );
  write(join(store, "hero", "manifest.json"), json(heroManifest()));
  write(join(store, "crate", "concept", "r1", "concept.png"), IMAGES.crateConcept);
  write(join(store, "crate", "manifest.json"), json(crateManifest()));
  write(join(store, "_gallery", "index.html"), "<p>gallery</p>");
  write(join(store, ".sync_fixture.db"), "sync state");
  write(join(store, "_pipeline", "approvals.json"), json(approvals()));
  write(join(store, "_pipeline", "coverage.json"), json(coverage()));
  write(
    join(store, "_pipeline", "manifests", "full.json"),
    json({
      profile: "example-dark",
      model: "flux2-klein-4b",
      round: "full",
      assets: [{ id: "hero", kind: "character", seed: 7, description: "a hero", views: ["back"] }],
    }),
  );
  write(join(store, "_pipeline", "manifests", "full-left.mirror"), "");
  write(join(store, "_pipeline", "logs", "full.log"), "done\n");
  return store;
}
