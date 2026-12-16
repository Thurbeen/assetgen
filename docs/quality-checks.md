# Quality checks

Unit 7 of the [plan](plan.md#the-17-units), built in `core/src/mesh/`: the objective measures of [Measuring quality](tools-and-licences.md#measuring-quality) for meshes, UVs, textures, renders and LODs, as a TypeScript library and as the `check` command.

Every check returns the same shape: a typed `metrics` object, and one `verdict` per threshold passed in. A check holds no threshold of its own. With no threshold it only measures.

```text
model.glb ──► load, apply node transforms ──┬─► weld by position ─► half-edge pass ─► mesh metrics
                                            │                    └► manifold-3d (cross-check)
                                            └─► UV triangles ─► stretch, texel density
                                                            └► islands ─► raster ─► overlap, padding
map.png, render.png ──► decode to RGBA ─► palette distance, atlas size, silhouette overlap

metrics + thresholds passed in ──► verdicts ──► passed
```

## Run a check

```sh
cd core
node src/cli.ts check mesh hero.glb --threshold maxBoundaryEdges=0 --threshold maxTriangles=5000
node src/cli.ts check uv hero.glb --texture-size 1024 --padding 4 --threshold maxOverlapPixels=0
node src/cli.ts check texture albedo.png --palette palette.json --threshold maxPaletteDistanceMax=0.05
node src/cli.ts check texture hero.glb --palette palette.json --threshold maxMaterials=1
node src/cli.ts check silhouette render.png cutout.png --palette palette.json --threshold minIou=0.9
node src/cli.ts check lod lod0.glb lod1.glb lod2.glb --budgets 5000,2500,1000 --threshold maxLodsWithoutUvs=0
```

Add `--json` for the full result. `node src/cli.ts check --help` lists every threshold.

| Exit code | Meaning |
| --- | --- |
| 0 | every threshold passed in holds, or none was passed |
| 1 | at least one threshold does not hold; each verdict names the value and the limit |
| 2 | wrong usage, an option of another check, a value out of range, or a file that cannot be read |
| 3 | the check itself failed; the error is printed |

A verdict reads `boundary edges 4 exceeds maxBoundaryEdges 0`. A threshold on a measure that could not be taken fails: `maxStretchL2` on a model with no UVs, for example. `check mesh` and `check uv` fail every threshold on a model with no triangle, since nothing on it can be measured.

An option with a negative value is written with `=`: `--symmetry-plane-x=-0.5`. Numbers are decimal, and a threshold is given once.

From TypeScript:

```ts
import { checkMesh } from "./src/mesh/index.ts";

const result = await checkMesh("hero.glb", { maxBoundaryEdges: 0, maxTriangles: 5000 });
result.passed;                  // false when a verdict failed
result.metrics.boundaryEdges;   // the number, whatever the thresholds
result.verdicts;                // [{ name, passed, value, limit, message }]
```

`checkUvs`, `checkTextures`, `checkSilhouette` and `checkLods` follow the same pattern.

## Mesh

`check mesh MODEL` reads every triangle primitive of a glTF or glb file, applies the node transforms, and welds vertices that have exactly the same position. glTF splits a vertex at every UV seam and hard edge, so topology is only visible after the weld. `--weld-tolerance D` welds on a grid of side `D` instead; a welded cell takes the position of its first vertex, so the symmetry error can move by up to about twice the cell's diagonal, `2√3·D`, but the bounds are always taken from the vertices before the weld.

A vertex no triangle uses counts in `vertices` and nowhere else. A vertex used only by a degenerate triangle still counts in `weldedVertices`, the bounds and the symmetry.

| Metric | Meaning | Threshold |
| --- | --- | --- |
| `triangles` | triangles in the file, for the budget of one LOD | `maxTriangles` |
| `vertices` | vertices in the file, including those no triangle uses | |
| `weldedVertices` | vertices left after the weld, among those a triangle uses | |
| `boundsMin`, `boundsMax` | the box around every vertex a triangle uses | |
| `boundaryEdges` | edges used by one triangle: a hole or an open border | `maxBoundaryEdges` |
| `nonManifoldEdges` | edges used by three triangles or more | `maxNonManifoldEdges` |
| `inconsistentEdges` | edges whose two triangles run the same way along them: one of the two is flipped | `maxInconsistentEdges` |
| `degenerateTriangles` | triangles with two corners at one position, or with no area | `maxDegenerateTriangles` |
| `symmetryMaxError`, `symmetryMeanError` | distance from each vertex, mirrored across the plane `x = 0`, to the nearest vertex, in model units | |
| `symmetryRelativeError` | `symmetryMaxError` divided by the bounding box diagonal | `maxSymmetryRelativeError` |
| `parts` | connected shells of the welded mesh | `maxParts` |
| `materials`, `primitives`, `meshNodes` | materials in use, draw primitives, nodes that carry a mesh | `maxMaterials`, `maxPrimitives` |
| `manifold3d` | the status [manifold-3d](https://github.com/elalish/manifold) gives the welded mesh, and whether it agrees with our pass | |

`--symmetry-plane-x X` moves the mirror plane. A triangle has no area when twice its area is at most 1e-12 times the square of its longest edge.

The half-edge pass is our own. manifold-3d reads the same welded mesh as a cross-check: `NoError` means it accepts it as an oriented 2-manifold. `agrees` is true when both say closed and oriented, or both say not. They disagree in one known case: two closed shells that touch along an edge. Our pass counts that edge as non-manifold (four triangles use it); manifold-3d pairs the four and accepts the mesh.

Not measured here:

- **Self-intersection.** It needs a triangle-against-triangle test over a spatial tree. The design gives it to the Blender worker (BVH overlap), unit 6.
- **Non-manifold vertices** (two fans that meet at one point). Only edges are counted.
- Symmetry compares vertices with vertices, not with the surface. A mirrored shape with different vertex positions on each side reports an error. The search is fast on a model centred on the plane (under 1 s for 200,000 vertices) and slow on one far from it (17 s for 100,000 vertices): pass `--symmetry-plane-x` for a model whose pivot is not on its mirror plane.

A model whose index list names a vertex it does not have, or with a position or UV that is not a finite number, is refused.

## UVs

`check uv MODEL --texture-size N|WxH --padding PIXELS` reads `TEXCOORD_0`. Both options are required: every UV measure is in pixels of that texture. The longest side read is 8192 pixels, because the islands are drawn at that size in memory.

| Metric | Meaning | Threshold |
| --- | --- | --- |
| `stretchL2` | root mean square stretch over the surface, 1 for a uniform unwrap | `maxStretchL2` |
| `stretchLinf` | the largest stretch of any triangle, 1 for a uniform unwrap | `maxStretchLinf` |
| `anisotropyMax`, `anisotropyMean` | the stretch factor of a triangle: how many times longer the texture is pulled one way than the other | `maxAnisotropy` |
| `texelDensityMean`, `texelDensityMin`, `texelDensityMax` | pixels per model unit of length | `minTexelDensity` |
| `texelDensitySpread` | standard deviation of the texel density divided by its mean, weighted by area | `maxTexelDensitySpread` |
| `islands` | UV islands | |
| `overlapPixels`, `overlappingIslandPairs`, `overlaps` | pixels covered by two islands, and the pairs | `maxOverlapPixels`, `maxOverlappingIslandPairs` |
| `islandPairsWithinPadding`, `closeIslands`, `minIslandGapPx` | island pairs with fewer than `--padding` empty pixels between them, and the smallest gap found | `maxIslandPairsWithinPadding` |
| `unmappedTriangles` | triangles in a primitive with no UVs | `maxUnmappedTriangles` |
| `zeroAreaUvTriangles` | triangles squeezed to a point or a line of the texture | `maxZeroAreaUvTriangles` |
| `uvTrianglesOutsideUnitSquare` | triangles with a UV outside 0 to 1 | `maxUvTrianglesOutsideUnitSquare` |

Stretch follows Sander, Snyder, Gortler and Hoppe, "Texture mapping progressive meshes" (2001). For each triangle the map from texture pixels to the surface has a Jacobian with two singular values, Γ ≥ γ. L-infinity is Γ; L2 is √((Γ² + γ²)/2), averaged over the surface by area. Both are divided by √(surface area / texture area) of the whole asset, so an unwrap at one scale reports 1 whatever the size of the model or the texture.

A plane whose UVs are stretched by a factor k reports `anisotropyMax = k`, `stretchLinf = √k` and `stretchL2 = √((k + 1/k)/2)`.

Islands are sets of triangles joined through vertices that share a position and a UV. Each island is drawn into a grid of the texture size, per material; a pixel belongs to an island when its centre is inside one of its triangles. A centre that lies exactly on an edge two triangles share belongs to one of them, so two islands that only touch do not overlap. The gap between two islands is the number of empty pixels between them, counted along rows, columns and diagonals. `overlaps` and `closeIslands` list the 20 worst pairs; the counts cover all of them. A pixel keeps the four islands with the lowest numbers that cover it: a fifth island and later ones are paired with those four, not with each other, so `overlappingIslandPairs` is a lower bound once six islands share a pixel.

Not measured here:

- a fold of one island over itself;
- the gap between an island and the border of the texture;
- overlap and padding outside 0 to 1. UVs are not wrapped: a triangle with a corner outside the unit square is counted in `uvTrianglesOutsideUnitSquare`, and only the part of it inside the square is drawn. The whole triangle still counts for stretch and texel density;
- an island so thin that it covers no pixel centre.

## Textures

`check texture FILE...` takes PNG files, models, or a mix of both. It reads each PNG file, and the base colour maps embedded in each model, whose materials it counts.

| Metric | Meaning | Threshold |
| --- | --- | --- |
| `paletteDistanceMean`, `paletteDistanceMax` | distance from each pixel to the nearest colour of `--palette`, over the pixels that are not fully transparent | `maxPaletteDistanceMean`, `maxPaletteDistanceMax` |
| `atlasWidth`, `atlasHeight` | size of the largest map | |
| `atlasLongestSide`, `atlasShortestSide` | over all maps | `maxAtlasSize`, `minAtlasSize` |
| `materials` | materials the model uses; `null` when only PNG files were given | `maxMaterials` |
| `maps` | the same numbers per map | |

The palette file is a JSON list of `#rrggbb` colours. Distance is Euclidean in [Oklab](https://bottosson.github.io/posts/oklab/): 0 is the same colour, 1 is black to white.

One material per asset is `--threshold maxMaterials=1` on the model.

Not built yet, from the design's texture row: baked-in lighting and seam contrast. Both need the normal map and the UV seams together.

## Render against concept

`check silhouette RENDER.png CONCEPT.png` compares two images of the same size. A pixel is inside a silhouette when its alpha is at least `--alpha-cutoff`, a whole number from 0 to 255 (128 unless passed).

| Metric | Meaning | Threshold |
| --- | --- | --- |
| `iou` | pixels inside both silhouettes divided by pixels inside either: 1 for the same shape, 0 for shapes that do not touch | `minIou` |
| `paletteHistogramDistance` | with `--palette`: each inside pixel goes to its nearest palette colour, and the distance is half the sum of the differences between the two shares per colour. 0 is the same mix of colours, 1 is no colour in common | `maxPaletteHistogramDistance` |

Two empty images overlap fully (`iou` 1); `renderPixels` and `conceptPixels` show that case. Images of different sizes are refused: the render and the cutout must come from the same camera.

Not built here: the image-embedding similarity. It needs an ONNX image encoder.

## LODs

`check lod LOD0 LOD1...` takes one file per level, LOD 0 first.

| Metric | Meaning | Threshold |
| --- | --- | --- |
| `lods[n].triangles` | triangles of level n | `--budgets N,N,...`, one per file |
| `lodsWithoutUvs` | lower levels that lost `TEXCOORD_0` when LOD 0 has it | `maxLodsWithoutUvs` |
| `lodsWithoutSkinWeights` | lower levels that lost `JOINTS_0` and `WEIGHTS_0`, or have a vertex with no weight, when LOD 0 is skinned | `maxLodsWithoutSkinWeights` |

Not built here: the silhouette error of a LOD against LOD 0. It needs renders, so it is `check silhouette` on two renders once the Blender worker makes them.

## Libraries

Versions are the latest stable on the npm registry on 16 December 2026, pinned exactly in `core/package.json`.

| Library | Version | Licence | Work it does |
| --- | --- | --- | --- |
| [@gltf-transform/core](https://gltf-transform.dev) | 4.5.1 | MIT | reads glTF and glb: accessors, node transforms, materials, embedded images |
| [manifold-3d](https://github.com/elalish/manifold) | 4.0.0 | Apache-2.0 | the manifold cross-check (WebAssembly) |
| [fast-png](https://github.com/image-js/fast-png) | 8.0.0 | MIT | decodes PNG files; Node has no PNG decoder. Not named in the design. |

Left out of this unit:

- **meshoptimizer 1.3.0.** The checks measure LODs and do not make them. It arrives with unit 11.
- **glTF-Validator 2.0.0-dev.3.10.** The format check belongs to the Godot import stage.
- **@gltf-transform/extensions.** A model that requires an extension is refused with a message that names it. An extension a model only uses is ignored.

PNG files with fewer than 8 bits per channel and no palette, or with one colour marked transparent, are refused.

## Tests

`npm test` in `core/` builds every mesh and image in code and writes it to a temporary folder: a cube, a cube with a face removed, a cube with a flipped face, a cube with a fin on one edge, two cubes that touch along an edge, a zero-area triangle, planes with uniform and stretched UVs, overlapping, touching, stacked and close UV islands. No model or image file is committed.
