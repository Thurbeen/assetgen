# Writing a model as code

Rules for an agent writing or editing a `model.py` on the code route. A game profile such as `peon-kin` points `model.script` at the game's own generator: there, build with the game's own library and rig, and use the parts library below only where the game's generator does. The asset's profile can add its own rules in `params.style.notes` of `asset.json`; read them first.

1. Silhouette first. The model must read as black fill against the sky at game zoom. Check `<asset>/review/review_front.png` and `review_side.png` for that before any detail.
2. Few big shapes. Build from a handful of blobs, tapered cylinders and beveled boxes. One shape per body mass beats three small ones.
3. Chunky. Thick limbs, big hands and feet, a big head. Thin parts vanish at game zoom.
4. Flat colours from a small palette. Keep 4 to 8 colours in one `PALETTE` dict and use `parts.toon(colour)` for each. No textures, no gradients.
5. Exaggerate what makes the character itself: the horns, the beard, the hat, the weapon. Make it bigger than real proportions.
6. Drop any detail smaller than about 3% of the height. It costs triangles and reads as noise.
7. Stay under the profile budget: `model.triangles` and `model.parts`. The model stage reports `over_budget`.
8. Every part is rigid on one bone. Pass each part to `parts.bind(part, rig, bone)`: weight 1 on one bone, no blending. Build the left side, then `parts.mirror` it.
9. Check every clip. Read every `<asset>/review/clip_<name>.png` sheet. Fix parts that clip through each other, float away from the body or sink below the ground.

## The parts library

`from assetgen import parts` (see `src/assetgen/parts/`):

| Call | Makes |
| --- | --- |
| `reset()` | an empty scene |
| `toon("#c04040")` | a flat material for one palette colour |
| `blob(name, at, size, material)` | a scaled UV sphere |
| `cylinder(name, start, end, radius, material, taper=1.0)` | a cylinder between two points; `taper` scales the end radius |
| `cone(name, base, tip, radius, material)` | a cone or spike |
| `box(name, at, size, material, bevel=0.0)` | a box with beveled edges |
| `tube(name, points, radius, material, taper=1.0)` | a tube along points |
| `horn(name, points, radius, material)` | a tube tapering to a point |
| `mirror(part)` | the right-side twin of a `.L` part, bound to the `.R` bone |
| `humanoid_armature(height, moved=None)` | root, hips, chest, neck, head, shoulder/elbow/hand, thigh/knee/foot `.L`/`.R`; `moved` sets a bone's head and tail |
| `bind(part, rig, bone)` | parents the part rigidly to one bone |
| `clip(rig, name, frames, turns, moves)` | one keyed clip as an action on its own NLA track |
| `humanoid_clips(rig)` | idle, walk, attack, hit and death for the humanoid armature |
| `export(path)` | a `.glb` with every clip |

Coordinates are metres, Z up, the character faces -Y and stands on Z = 0. Clip angles are degrees around each bone's own axes: a positive x tilts the bone's tip forward.
