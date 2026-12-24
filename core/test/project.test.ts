import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { ContractError } from "../src/contract.ts";
import {
  conceptPrompt,
  type ProjectAsset,
  type ProjectConfig,
  poseRule,
  readProject,
  redrawPrompt,
  rigPosePrompt,
  rigPoseViews,
  usualPose,
  viewChecklist,
  viewPrompt,
  viewsOf,
} from "../src/project/index.ts";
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
  const pose = (config: ProjectConfig, kind: string) => poseRule(config, { id: "one", kind });
  assert.match(pose(project, "gnome") ?? "", /A pose.*arms .* clear of the body.*legs apart.*hands open/);
  assert.match(pose({ ...project, pose: { humanoid: "T" } }, "gnome") ?? "", /T pose/);
  assert.match(pose(project, "snail") ?? "", /rest pose.*every limb visible and apart/);
  assert.equal(pose(project, "statue"), undefined);
  assert.equal(pose(project, "planter"), undefined);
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

test("a redrawn concept keeps the front view rule, the pose and the framing", () => {
  const prompt = redrawPrompt(project, { id: "tom", kind: "gnome", prompt: "A gnome with a lantern" });
  assert.match(prompt, /^Redraw in soft clay\. A gnome with a lantern\./);
  assert.match(prompt, /facing the viewer/);
  assert.match(prompt, /A pose/);
  assert.match(
    prompt,
    /plain background\. No cast shadow on the ground or the background: the subject shows only its own shading\.$/,
  );
});

const everyPrompt = (asset: ProjectAsset) => [
  redrawPrompt(project, asset),
  viewPrompt(project, asset, "left"),
  rigPosePrompt(project, asset, "front"),
];

test("an asset that keeps its subject's pose is never asked for another, except in its rig pose", () => {
  const gnome = { id: "tom", kind: "gnome", prompt: "A gnome with a lantern", subject: "0123456789ab" };
  for (const asset of [gnome, { ...gnome, pose: "as-drawn" as const }]) {
    const [redraw, view, rig] = everyPrompt(asset);
    for (const drawn of [conceptPrompt(project, asset), redraw, view]) assert.doesNotMatch(drawn ?? "", /A pose/);
    assert.match(rig ?? "", /A pose/);
    const checklist = viewChecklist(project, asset);
    assert.equal(checklist.pose, undefined, "a reviewer is not told to look for a pose nobody asked for");
    assert.match(checklist.rig_pose?.pose ?? "", /A pose/);
  }
});

test("the redraw, the views, the rig pose and the checklist all ask for the rest pose the asset was drawn in", () => {
  const deer = { id: "deer", kind: "snail", prompt: "A deer", subject: "0123456789ab", pose: "four-legs" as const };
  for (const prompt of everyPrompt(deer)) assert.match(prompt, /on all fours/);
  const checklist = viewChecklist(project, deer);
  assert.match(checklist.pose ?? "", /on all fours/);
  assert.equal(checklist.rig_pose?.pose, checklist.pose);
  const gnome = { id: "tom", kind: "gnome", prompt: "A gnome", subject: "0123456789ab", pose: "two-legs" as const };
  for (const prompt of everyPrompt(gnome)) assert.match(prompt, /A pose/);
});

test("only an animated body has a pose to choose: two legs by default, any other body keeps its subject's", () => {
  const usual = (kind: string) => usualPose(project, { id: "one", kind });
  assert.deepEqual(["gnome", "snail", "statue", "planter"].map(usual), ["two-legs", "as-drawn", undefined, undefined]);
});

test("project rules prints the checklist of one asset as JSON", () => {
  const rules = spawnSync(process.execPath, [CLI, "project", "rules", written(project), "trellis", "planter"], {
    encoding: "utf8",
  });
  assert.equal(rules.status, 0);
  const checklist = JSON.parse(rules.stdout);
  assert.deepEqual(
    checklist.views.map((view: { view: string }) => view.view),
    ["front", "back", "left", "right"],
  );
  assert.equal(checklist.reason, "thin: nothing to see from above");
  const posed = [CLI, "project", "rules", written(project), "deer", "snail", "--pose", "four-legs"];
  const ofDeer = spawnSync(process.execPath, posed, { encoding: "utf8" });
  assert.match(JSON.parse(ofDeer.stdout || "{}").pose ?? ofDeer.stderr, /on all fours/);
  const wrong = [CLI, "project", "rules", written(project), "deer", "snail", "--bad"];
  const refused = spawnSync(process.execPath, wrong, { encoding: "utf8" });
  assert.equal(refused.status, 2);
  assert.match(refused.stderr, /^usage:/);
});

test("project prompts prints the concept, redraw and view prompts of one asset as JSON", () => {
  const run = spawnSync(
    process.execPath,
    [CLI, "project", "prompts", written(project), "slug", "snail", "A garden snail"],
    { encoding: "utf8" },
  );
  assert.equal(run.status, 0, run.stderr);
  const prompts = JSON.parse(run.stdout);
  const asset = { id: "slug", kind: "snail", prompt: "A garden snail" };
  assert.equal(prompts.concept, conceptPrompt(project, asset));
  assert.equal(prompts.redraw, redrawPrompt(project, asset));
  assert.deepEqual(prompts.views, { left: viewPrompt(project, asset, "left") });
});

const withCards: ProjectConfig = {
  ...project,
  kinds: { ...project.kinds, card: { body: "object", flat: true, views: [] } },
  assets: { ...project.assets, toad: { body: "creature", reason: "a four-legged toad gnome" } },
};

test("an asset's own body replaces its kind's, so a four-legged gnome gets the creature pose", () => {
  assert.match(poseRule(withCards, { id: "toad", kind: "gnome" }) ?? "", /rest pose.*every limb visible and apart/);
  assert.match(poseRule(withCards, { id: "tom", kind: "gnome" }) ?? "", /A pose/);
  assert.match(viewChecklist(withCards, { id: "toad", kind: "gnome" }).pose ?? "", /rest pose/);
  assert.deepEqual(viewsOf(withCards, { id: "toad", kind: "gnome" }), ["front", "back", "left", "right"]);
});

test("a flat kind is drawn from the front only, flat and centred, and its rules are never refused", () => {
  const card = { id: "ace", kind: "card", prompt: "A playing card with a mushroom" };
  assert.deepEqual(viewsOf(withCards, card), ["front"]);
  assert.match(conceptPrompt(withCards, card), /flat 2D image, seen straight on.*centred/);
  assert.match(viewChecklist(withCards, card).flat ?? "", /flat 2D image/);
  const rules = spawnSync(process.execPath, [CLI, "project", "rules", written(withCards), "ace", "card"], {
    encoding: "utf8",
  });
  assert.equal(rules.status, 0, rules.stderr);
  assert.match(conceptPrompt(withCards, { ...card, kind: "planter" }), /^(?!.*flat 2D)/);
  const broken = { ...withCards, kinds: { card: { body: "object", flat: true, views: ["top"] } } };
  assert.throws(() => readProject(written(broken)), /card is flat/);
  const check = spawnSync(process.execPath, [CLI, "project", "check", written(broken)], { encoding: "utf8" });
  assert.equal(check.status, 1);
  assert.match(check.stderr, /card is flat: it has no views besides the front/);
});

test("the shadow rule is structured: no cast shadow by default, a ground shadow only when asked", () => {
  const asset = { id: "pot", kind: "planter", prompt: "A clay pot" };
  assert.match(conceptPrompt(project, asset), /No cast shadow on the ground.*only its own shading/);
  assert.match(viewPrompt(project, asset, "top"), /No cast shadow/);
  assert.match(viewChecklist(project, asset).shadow ?? "", /No cast shadow/);
  const shadowed = { ...project, shadow: "ground" as const };
  assert.match(conceptPrompt(shadowed, asset), /soft shadow on the ground/);
  const inFraming = { ...project, framing: "plain background, no cast shadow" };
  assert.equal(
    readProject(written(inFraming)).framing,
    "plain background, no cast shadow",
    "an older config still loads",
  );
  const check = spawnSync(process.execPath, [CLI, "project", "check", written(inFraming)], { encoding: "utf8" });
  assert.equal(check.status, 1);
  assert.match(check.stderr, /framing speaks of shadows: use the shadow field/);
});

test("project check with an asset list fails on every asset whose kind is not declared", () => {
  const assets = join(tempDir("assets"), "assets.json");
  writeFileSync(
    assets,
    JSON.stringify([
      { id: "tom", kind: "gnome" },
      { id: "spray", kind: "fountain" },
      { id: "sign", kind: "banner" },
    ]),
  );
  const check = spawnSync(process.execPath, [CLI, "project", "check", written(project), assets], { encoding: "utf8" });
  assert.equal(check.status, 1);
  assert.match(check.stderr, /spray \(fountain\), sign \(banner\): kind not declared in Garden/);
  writeFileSync(assets, JSON.stringify({ tom: "gnome" }));
  const notAList = spawnSync(process.execPath, [CLI, "project", "check", written(project), assets], {
    encoding: "utf8",
  });
  assert.equal(notAList.status, 1);
  assert.match(notAList.stderr, /assets\.json: .*must be array/);
  writeFileSync(assets, "[1,");
  const broken = spawnSync(process.execPath, [CLI, "project", "check", written(project), assets], { encoding: "utf8" });
  assert.equal(broken.status, 1);
  assert.match(broken.stderr, /assets\.json: /);
});

test("an animated asset gets rig-pose images of every view, redrawn from its approved concept in the pose rule", () => {
  const gnome = { id: "tom", kind: "gnome", prompt: "A gnome with a lantern" };
  assert.deepEqual(rigPoseViews(project, gnome), ["front", "back", "left", "right"]);
  const front = rigPosePrompt(project, gnome, "front");
  assert.match(front, /^Redraw this exact subject from the approved concept/);
  assert.match(front, /facing the viewer.*A pose/);
  assert.match(rigPosePrompt(project, gnome, "left"), /left edge of the image.*A pose/);
  const checklist = viewChecklist(project, gnome).rig_pose;
  assert.deepEqual(
    checklist?.views.map((view) => view.view),
    ["front", "back", "left", "right"],
  );
  assert.match(checklist?.pose ?? "", /A pose/);
  assert.match(
    checklist?.against.join(" ") ?? "",
    /same design, parts, proportions and palette as the approved concept/,
  );
});

test("a still asset gets a rig-pose image only for the views its config corrects, such as a straight-down top", () => {
  const corrected: ProjectConfig = {
    ...project,
    assets: { ...project.assets, well: { rig_pose: ["top"], reason: "the approved top is angled" } },
  };
  assert.deepEqual(rigPoseViews(corrected, { id: "pot", kind: "planter" }), []);
  assert.equal(viewChecklist(corrected, { id: "pot", kind: "planter" }).rig_pose, undefined);
  assert.deepEqual(rigPoseViews(corrected, { id: "well", kind: "planter" }), ["top"]);
  assert.match(
    rigPosePrompt(corrected, { id: "well", kind: "planter", prompt: "A well" }, "top"),
    /looks straight down/,
  );
  const run = spawnSync(
    process.execPath,
    [CLI, "project", "prompts", written(corrected), "well", "planter", "A stone well"],
    { encoding: "utf8" },
  );
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(Object.keys(JSON.parse(run.stdout).rig_pose), ["top"]);
});

test("a background with no subject on a field is refused on a kind or an asset that the 3D step builds", () => {
  const composedGnome = {
    ...project,
    kinds: { ...project.kinds, gnome: { ...project.kinds.gnome, background: "composed" } },
  };
  assert.throws(
    () => readProject(written(composedGnome)),
    /gnome: a composed background has no subject to build in 3D/,
  );
  const tiledTrellis = { ...project, assets: { trellis: { views: ["back"], background: "full-bleed" } } };
  assert.throws(
    () => readProject(written(tiledTrellis)),
    /trellis: a full-bleed background has no subject to build in 3D/,
  );
});

test("project check resolves each listed asset, so a composed override on an animated kind is refused", () => {
  const composedTom = { ...project, assets: { tom: { background: "composed" } } };
  const assets = join(tempDir("assets"), "assets.json");
  writeFileSync(assets, JSON.stringify([{ id: "tom", kind: "gnome" }]));
  const check = spawnSync(process.execPath, [CLI, "project", "check", written(composedTom), assets], {
    encoding: "utf8",
  });
  assert.equal(check.status, 1);
  assert.match(check.stderr, /tom: a composed background has no subject to build in 3D/);
});

const EXAMPLE = readProject(join(import.meta.dirname, "..", "..", "examples", "tabletop", "project.json"));

test("a rider on the example project is drawn as two parts: the rider in the project pose, the mount at rest", () => {
  const rider = { id: "beetle-rider", kind: "meeple", prompt: "A meeple riding a beetle" };
  const pose = poseRule(EXAMPLE, rider) ?? "";
  assert.match(pose, /rider .*T pose/);
  assert.match(pose, /mount .*rest pose/);
  assert.match(pose, /two separate parts/);
  assert.doesNotMatch(pose, /A pose/);
  assert.equal(viewChecklist(EXAMPLE, rider).pose, pose);
  assert.ok(conceptPrompt(EXAMPLE, rider).includes(pose));
  assert.deepEqual(rigPoseViews(EXAMPLE, rider), viewsOf(EXAMPLE, rider));
  assert.match(poseRule({ ...EXAMPLE, pose: { humanoid: "A" } }, rider) ?? "", /rider .*A pose/);
});

test("a cast shadow on an approved image is a note for the reviewer, never a reason to redraw it", () => {
  const asset = { id: "scout", kind: "meeple" };
  const checklist = viewChecklist(EXAMPLE, asset);
  assert.match(checklist.shadow ?? "", /No cast shadow/);
  assert.match(checklist.shadow_on_approved ?? "", /approved image is a note, never a redraw/);
  assert.match(checklist.shadow_on_approved ?? "", /redrawn for another reason/);
  assert.equal(viewChecklist({ ...EXAMPLE, shadow: "ground" }, asset).shadow_on_approved, undefined);
});
