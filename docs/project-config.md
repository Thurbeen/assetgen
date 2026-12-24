# Project config

thurcast serves any game. What belongs to one game sits in its project config: its asset kinds, the views of each kind, which kinds are animated and in which pose, its style and palette, and its canvas sizes. The klein stages, the review checklist and the dashboard read only that file. The Python pipeline builds its concept, redraw and view prompts from it too, for an asset created with `--project` and `--kind` (see [local pipeline](local-pipeline.md)).

| What | Where |
| --- | --- |
| Fields and their meaning | [`core/schemas/project.schema.json`](../core/schemas/project.schema.json), written from `core/src/project/schema.ts` |
| View and pose rules | `core/src/project/rules.ts` |
| Example project | [`examples/tabletop/`](../examples/tabletop/README.md) |
| A real project's config | `<name>.project.json` in the private profile folder: `$THURCAST_PROFILES`, else `~/.config/thurcast/profiles`. Never in this repository. |

## Add a project

1. Copy [`examples/tabletop/project.json`](../examples/tabletop/project.json) to `<profiles>/<name>.project.json`. A real project's file never goes in this repository: see [Private content check](private-content.md).
2. Declare every kind under `kinds`, flat ones included: an asset of a kind the config does not name is refused. For each, set `body`, `animated` if it gets a skeleton, its `views`, and `square` for flat or wide subjects such as tiles.
3. Pick `pose.humanoid`: `A` or `T`.
4. Write your style and palette in `style.concept` and `style.edit`, and your background and light in `framing`. A confirmed [artistic direction](direction.md) replaces the two style texts for new assets.
5. Name the assets whose views, body or background differ from their kind's under `assets`, each with a `reason`.
6. Check it, with your asset list if you have one:

   ```sh
   node core/src/cli.ts project check <profiles>/<name>.project.json [assets.json]
   ```

7. Build a batch with `kleinBatch({ profile: readProject(path), assets, ... })`, as `core/test-klein/example-project.test.ts` does, and queue it: see [Runner](runner.md).

`project check` refuses what the schema cannot express:

- a `framing` that mentions shadows: shadows go in `shadow`;
- a `full-bleed` or `composed` background on a kind or asset the 3D step builds (one with views, rig-pose views, a skeleton or a body with limbs);
- a `flat` kind with `views`.

## View rules

The front is always the concept itself. A project picks which other views each kind gets; the meaning of each view is fixed, so the generator, the review checklist and the dashboard agree on it.

| View | Camera | Which way the subject faces |
| --- | --- | --- |
| `front` | level with the middle of the subject, straight in front of it | the viewer |
| `back` | level with the middle, straight behind it | away from the viewer; only its back shows |
| `left` | level with the middle, at 90 degrees to its left side | the left edge of the image; a true profile, never a three-quarter view |
| `right` | level with the middle, at 90 degrees to its right side | the right edge of the image; a true profile, never a three-quarter view |
| `top` | directly above, looking straight down | its top fills the view; never an angled or isometric view |

Between views, the same parts, props, hands and palette stay in the same places, in the same pose. A view draws only what the reference shows, seen from its angle, and adds nothing. `framing` is the same for the concept and every view: one subject, entirely in frame. `view_wording` can change a view's prompt; the meaning the review checks stays the one above.

The views stage redraws the right view when left and right face the same way: see the [facing check](image-worker.md#the-facing-check).

## Pose rule

An animated asset must be rig-ready, in its source image and in every view:

| Body | Pose |
| --- | --- |
| humanoid, `pose.humanoid: "A"` | standing straight, arms down and out at about 45 degrees, clear of the body |
| humanoid, `pose.humanoid: "T"` | standing straight, arms straight out to the sides at shoulder height, clear of the body |
| both humanoid poses | legs apart, hands open with the fingers apart, nothing held across the body, no action pose |
| creature | standing still, every limb visible and apart from the body and the other limbs, tail and wings clear of the body, no action pose |
| rider | the rider in the humanoid pose, the mount in its rest pose, each with its own skeleton |

An object, or a kind that is not animated, gets no pose rule. An asset's own `body` picks the row: a four-legged asset of an animated humanoid kind gets the creature pose. An asset with a [subject](direction.md#pose-of-a-subject) has a pose of its own, kept in its brief: pass it to `project rules` and `project prompts` as `--pose`.

## Rig-pose images

The approved concept is the concept art and stays locked. When the 3D step needs images that follow the rules, the asset gets rig-pose images beside it, one per view, redrawn from the approved concept with the same design, parts, proportions and palette. Only the pose and the camera change.

```text
approved concept (locked)  ──redraw──►  rig_pose.png, rig_pose_<view>.png  ──►  cutout ──► shape ──► game (rig)
 concept.png, concept_<view>.png          reviewed and approved on their own      reads a rig-pose image over the concept view it stands for
```

| Asset | Rig-pose images |
| --- | --- |
| animated | every view, in the pose rule of its body |
| still, with `assets.<id>.rig_pose` | the views listed, such as a straight-down `top` |
| still, without it | none |

On the dashboard they are a review item of their own, reviewed as one set: approving or commenting on them never touches the concept's approval, they can be approved only once the concept is, a comment sends them back for a redraw, and a redrawn concept voids their approval.

Once approved, bring one into a Python work folder and rebuild from the cutout:

```sh
thurcast asset rig-pose <asset dir> <image> --view <view>
thurcast asset run <asset dir> --from cutout
```

A rig-pose image counts only while the concept view it stands for keeps the bytes it had when the image was brought in. Redraw that view and the cutout reads the new concept view again and lists the outdated image under `outdated_rig_poses` in its metrics.

## The review checklist

`project rules` prints, as JSON, everything one asset is reviewed against: its views with their camera and facing, its pose rule, the flat rule, the consistency rules, the framing, the shadow rule, the rig-pose checklist and the reason for an asset's own views. A reviewer, a person or an agent, judges each view against it; the dashboard shows it under "View rules" on the asset's review page. `project prompts` prints the prompts the stages draw with.

```sh
node core/src/cli.ts project check examples/tabletop/project.json examples/tabletop/assets.json
node core/src/cli.ts project rules examples/tabletop/project.json scout meeple
```

With `shadow: none`, a cast shadow on an approved image is a note in the checklist (`shadow_on_approved`), never a reason to redraw: it goes only when the image is redrawn for another reason.
