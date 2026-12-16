import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { ContractError } from "../src/contract.ts";
import { type ProjectConfig, poseRule, readProject, viewChecklist, viewsOf } from "../src/project/index.ts";
import { tempDir } from "./runner/support.ts";

const CLI = join(import.meta.dirname, "..", "src", "cli.ts");

const project: ProjectConfig = {
  name: "Garden",
  canvas: { width: 512, height: 512, square_side: 512, steps: 1 },
  style: { concept: "soft clay", edit: "Redraw in soft clay." },
  framing: "plain background",
  front_phrases: [],
  facing_redraws: 0,
  pose: { humanoid: "A" },
  kinds: {
    gnome: { body: "humanoid", animated: true, views: ["back", "left", "right"] },
    snail: { body: "creature", animated: true, views: ["left"] },
    statue: { body: "humanoid", views: ["back"] },
    planter: { body: "object", views: ["top", "back", "left", "right"] },
  },
  assets: { trellis: { views: ["back", "left", "right"], reason: "thin: nothing to see from above" } },
};

const written = (value: unknown) => {
  const path = join(tempDir("project"), "project.json");
  writeFileSync(path, JSON.stringify(value));
  return path;
};

test("views come in a fixed order, the front first, and an asset's own views replace its kind's", () => {
  assert.deepEqual(viewsOf(project, { id: "pot", kind: "planter" }), ["front", "back", "left", "right", "top"]);
  assert.deepEqual(viewsOf(project, { id: "trellis", kind: "planter" }), ["front", "back", "left", "right"]);
  assert.equal(viewChecklist(project, { id: "trellis", kind: "planter" }).reason, "thin: nothing to see from above");
  assert.throws(
    () => viewsOf(project, { id: "x", kind: "fountain" }),
    /the kind fountain is not in the project Garden/,
  );
});

test("only an animated humanoid or creature gets the rig-ready pose, in the pose the project picks", () => {
  assert.match(poseRule(project, "gnome") ?? "", /A pose.*arms .* clear of the body.*legs apart.*hands open/);
  assert.match(poseRule({ ...project, pose: { humanoid: "T" } }, "gnome") ?? "", /T pose/);
  assert.match(poseRule(project, "snail") ?? "", /rest pose.*every limb visible and apart/);
  assert.equal(poseRule(project, "statue"), undefined);
  assert.equal(poseRule(project, "planter"), undefined);
});

test("a project config with a view the rules do not define is refused", () => {
  const broken = { ...project, kinds: { gnome: { body: "humanoid", views: ["three-quarter"] } } };
  assert.throws(() => readProject(written(broken)), ContractError);
  const check = spawnSync(process.execPath, [CLI, "project", "check", written(broken)], { encoding: "utf8" });
  assert.equal(check.status, 1);
  assert.equal(
    spawnSync(process.execPath, [CLI, "project", "check", written(project)], { encoding: "utf8" }).stdout,
    "ok: Garden, 4 kinds\n",
  );
});
