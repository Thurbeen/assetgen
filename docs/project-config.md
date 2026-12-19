# Project config

assetsmith serves any game. What belongs to one game sits in that game's project config: its asset kinds, the views of each kind, which kinds are animated and in which pose, its style and palette, and its canvas sizes. The klein stages, the review checklist and the dashboard read only that file; they never name a kind, a view set or a style of their own. The Python pipeline builds its concept, redraw and view prompts from it too, for an asset created with `--project` and `--kind`; every other param still comes from its TOML profile.

| What | Where |
| --- | --- |
| Schema | `core/src/project/schema.ts`, written to [`core/schemas/project.schema.json`](../core/schemas/project.schema.json) |
| View and pose rules | `core/src/project/rules.ts` |
| Example project | [`examples/tabletop/`](../examples/tabletop/README.md) |
| A real project's config | `<name>.project.json` in the private profile folder: `$ASSETSMITH_PROFILES`, else `~/.config/assetsmith/profiles`. Never in this repository. |

```text
project.json ──► readProject ──► view and pose rules ──┬─► concept and view prompts (kleinBatch)
 (validated)                     viewsOf, poseRule,    ├─► Python concept and views stages (project prompts)
                                 viewChecklist         ├─► review checklist (project rules)
                                                       └─► dashboard: views, rules and step labels per asset
```

## Fields

| Field | Meaning |
| --- | --- |
| `name` | The project's name, shown by `project check` and in its error messages. A batch takes its own `project` name. |
| `canvas` | `width`, `height`, `square_side` and `steps` of a draft draw. |
| `style.concept` | Style and palette, added after an asset's prompt for its concept. |
| `style.edit` | Put before an asset's prompt when its concept is redrawn from a reference. |
| `framing` | Background, light and margin, added to the concept and every view. Never shadows: `project check` refuses a framing that mentions them. |
| `shadow` | `none` (the default): no cast shadow on the ground or the background, only the subject's own shading. `ground`: a soft shadow right under the subject. Added to the concept and every view. With `none`, the review checklist adds `shadow_on_approved`: a cast shadow on an approved image is a note, never a redraw; it goes only when the image is redrawn for another reason. |
| `consistency` | Optional: what else stays the same between views, added after the generic consistency rule. |
| `front_phrases` | Phrases of a prompt that ask for the front view, dropped from the other views' prompts. |
| `facing_redraws` | The most redraws of the right view when left and right face the same way. |
| `designs` | Optional: how many preview designs are drawn per asset for gate 1, where you pick one. 3 when absent. |
| `pose.humanoid` | `A` or `T`: the rig-ready pose of every animated humanoid. |
| `kinds.<kind>.body` | `humanoid` (two arms, two legs), `creature` (any other body with limbs), `rider` (a humanoid on a mount: two parts, the rider in the project pose and the mount in its rest pose, each with its own skeleton) or `object`. |
| `kinds.<kind>.animated` | The kind gets a skeleton: its source image and every view show the rig-ready pose. |
| `kinds.<kind>.views` | The views drawn after the front: any of `back`, `left`, `right`, `top`. |
| `kinds.<kind>.square` | Drawn on a square canvas of `canvas.square_side`. |
| `kinds.<kind>.background` | `field` (the default): `framing` applies. `dark`: one subject on a plain black field, for effects a generator cannot cut out. `full-bleed`: a tileable texture edge to edge, with no framing and no shadow rule. `composed`: a whole design with its own background, with no framing and no shadow rule. These two are refused on a kind or an asset the 3D step builds: one with views, rig-pose views, a skeleton or a body with limbs. `project check` with an asset list also checks each asset with its kind's values, so an asset's own background on an animated kind is caught. The review checklist shows the framing that applies. |
| `kinds.<kind>.flat` | A flat 2D image such as an icon or a UI piece: the front only, seen straight on with no perspective, and centred unless its background is `full-bleed` or `composed`. Its `views` must be empty. |
| `assets.<id>.views` | Replaces the views of that asset's kind; `reason` says why, and the review shows it. |
| `assets.<id>.rig_pose` | The views redrawn as rig-pose images for the 3D step, such as `["top"]` for a still asset whose approved top is angled. An animated asset gets every one of its views by default. |
| `assets.<id>.background` | Replaces the background of that asset's kind. |
| `assets.<id>.body` | Replaces the body of that asset's kind, so a four-legged asset of a humanoid kind gets the creature pose. |
| `steps` | `labels`, `gates` and `order`: how the dashboard names and orders the steps of a run. A dashboard project's own `steps` win. |
| `workflow` | `lanes` and `gates` of the dashboard's workflow view, and `models`: the image model of the `previews` lane (`klein-4b` by default) and of the `batch-a` lane (`klein-base-4b` by default), see [image-worker.md](image-worker.md). These two keys name the default lanes and stay the same when `lanes` replaces them. A lane has an `id`, a `label`, a `place` (`home`, `rented` or `cpu`) and the `stages` of a batch that belong to it; a gate has an `id`, a `label` and the `stages` whose owner approval it is. Each list replaces the default one; see [steps.md](steps.md#workflow). |
| `view_wording.<view>` | Replaces the generic prompt of a view. The meaning the review checks stays the generic rule. |

Every kind of the project is declared, flat ones included, so `project rules` has rules for every asset. An asset of a kind the config does not name is refused: `project check FILE ASSETS` lists every such asset of an asset list. A view outside the five below is refused when the config is read.

## View rules

The front is always the concept itself. A project picks which other views each kind gets; the meaning of each view is fixed here, so the generator, the review checklist and the dashboard agree on it.

| View | Camera | Which way the subject faces |
| --- | --- | --- |
| `front` | level with the middle of the subject, straight in front of it | the viewer |
| `back` | level with the middle, straight behind it | away from the viewer; only its back shows |
| `left` | level with the middle, at 90 degrees to its left side | the left edge of the image; a true profile, never a three-quarter view |
| `right` | level with the middle, at 90 degrees to its right side | the right edge of the image; a true profile, never a three-quarter view |
| `top` | directly above, looking straight down | its top fills the view; never an angled or isometric view |

Between views, the same parts, props, hands and palette stay in the same places, in the same pose. A view draws only what the reference shows, seen from its angle, and adds nothing. `framing` is the same for the concept and every view: one subject, entirely in frame.

The views stage checks that `left` and `right` face opposite ways and redraws the right one up to `facing_redraws` times; see [Image worker](image-worker.md#the-facing-check).

## Pose rule

An animated asset must be rig-ready, in its source image and in every view:

| Body | Pose |
| --- | --- |
| humanoid, `pose.humanoid: "A"` | standing straight, arms down and out at about 45 degrees, clear of the body |
| humanoid, `pose.humanoid: "T"` | standing straight, arms straight out to the sides at shoulder height, clear of the body |
| both humanoid poses | legs apart, hands open with the fingers apart, nothing held across the body, no action pose |
| creature | standing still, every limb visible and apart from the body and the other limbs, tail and wings clear of the body, no action pose |

An object, or a kind that is not animated, gets no pose rule: `animated` on an object has no effect. An asset's own `body` picks the row: an asset of an animated humanoid kind whose body is a creature gets the creature pose.

## Rig-pose images

The approved concept is the concept art: it stays locked. The 3D step needs images that follow the rules, so an asset can get rig-pose images beside it, one per view, redrawn from the approved concept with the same design, parts, proportions and palette. Only the pose and the camera change.

```text
approved concept (locked)  ──redraw──►  rig_pose.png, rig_pose_<view>.png  ──►  cutout ──► shape ──► game (rig)
 concept.png, concept_<view>.png          reviewed and approved on their own      reads a rig-pose image over the concept view it stands for
```

| Asset | Rig-pose images |
| --- | --- |
| animated (it has a pose rule) | every view: the pose rule of its body, in its own design |
| still, with `assets.<id>.rig_pose` | the views listed, such as a straight-down `top` |
| still, without it | none |

`project prompts` prints their prompts under `rig_pose`, and `project rules` prints their checklist under `rig_pose`: each view's camera and facing, the pose rule, and what must match the approved concept.

In the store they are `rig_pose.png` (the front) and `rig_pose_<view>.png`, in a round of their own. The dashboard shows them beside the approved concept, as a review item of their own whose approvals use the round `rig-pose:<concept round>:<rounds>`: approving or commenting on them never touches the concept's approval. They are reviewed as one set, so redrawing one view asks for a new review of the set, and they can be approved only once the concept is. A redrawn concept has a new round, so it voids their approval. A comment sends them back for a redraw.

Once approved, `assetsmith rig-pose <asset dir> <image> --view <view>` brings one into a Python work folder, once the concept view it stands for is drawn, and marks the cutout and later stages stale: go on with `assetsmith run <asset dir> --from cutout`. The cutout reads a rig-pose image over the concept view it stands for (front, back, left or right), so the shape and game stages, rigging included, build from it. A rig-pose image counts only while the concept image it stands for keeps the bytes it had when the rig-pose image was brought in: redraw that view, for example with a plain `assetsmith run` that starts at the concept, and the cutout reads the new concept view again and lists the outdated image under `outdated_rig_poses` in its metrics. A top view has no Python stage: a runner batch passes it, like any image, to the cutout stage that needs the stage which drew it.

## The review checklist

`node core/src/cli.ts project rules FILE ASSET KIND` prints the rules one asset is reviewed against, as JSON: its views with their camera and facing, its pose rule, the flat rule of a flat kind, the consistency rules, the framing, the shadow rule when the subject sits on a field, the rig-pose checklist when the asset has rig-pose images, and the reason of an asset's own views. A reviewer, a person or an agent, judges each view of the asset against it, and the dashboard shows it under "View rules" on the asset's review page.

```sh
node core/src/cli.ts project check examples/tabletop/project.json examples/tabletop/assets.json
node core/src/cli.ts project rules examples/tabletop/project.json scout meeple
```

## Add a project from zero

1. Copy [`examples/tabletop/project.json`](../examples/tabletop/project.json) to `~/.config/assetsmith/profiles/<name>.project.json` (or `$ASSETSMITH_PROFILES`). A real project's file never goes in this repository: see [Private content check](private-content.md).
2. List your kinds under `kinds`. For each, set `body`, `animated` if it gets a skeleton, its `views`, and `square` for flat or wide subjects such as tiles.
3. Pick `pose.humanoid`: `A` or `T`.
4. Write your style and palette in `style.concept` and `style.edit`, and your background and light in `framing`.
5. Name the assets whose views or body differ from their kind's under `assets`, each with a `reason`.
6. Check it: `node core/src/cli.ts project check ~/.config/assetsmith/profiles/<name>.project.json [assets.json]`.
7. Build a batch with `kleinBatch({ profile: readProject(path), assets, ... })`, as `core/test-klein/example-project.test.ts` does, and queue it: see [Runner](runner.md).
