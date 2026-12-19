# Quality checks

Built in `core/src/mesh/`: objective measures for meshes, UVs, textures, renders and LODs, as a TypeScript library and as the `check` command.

Every check returns a typed `metrics` object and one `verdict` per threshold passed in. A check holds no threshold of its own: with none, it only measures.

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

Add `--json` for the full result. `node src/cli.ts check --help` lists every threshold. From TypeScript, `checkMesh`, `checkUvs`, `checkTextures`, `checkSilhouette` and `checkLods` in `core/src/mesh/index.ts` return the same result.

| Exit code | Meaning |
| --- | --- |
| 0 | every threshold passed in holds, or none was passed |
| 1 | at least one threshold does not hold; each verdict names the value and the limit |
| 2 | wrong usage, an option of another check, a value out of range, or a file that cannot be read |
| 3 | the check itself failed; the error is printed |

A threshold on a measure that could not be taken fails: `maxStretchL2` on a model with no UVs, for example. `check mesh` and `check uv` fail every threshold on a model with no triangle.

An option with a negative value is written with `=`: `--symmetry-plane-x=-0.5`.

## Mesh

`check mesh` applies the node transforms and welds vertices that share a position, since glTF splits a vertex at every UV seam and hard edge. `--weld-tolerance D` welds on a grid of side `D` instead; the symmetry error can then move by up to `2√3·D`.

- Symmetry mirrors each vertex across `x = 0` (`--symmetry-plane-x` moves the plane) and measures the distance to the nearest vertex, not to the surface. Pass the plane for a model whose pivot is off its mirror plane: the search is slow far from it.
- [manifold-3d](https://github.com/elalish/manifold) cross-checks our half-edge pass. They disagree in one known case: two closed shells that touch along an edge. Our pass counts that edge as non-manifold; manifold-3d accepts the mesh.
- Not measured: self-intersection (the [Blender worker](blender-worker.md#intersections) counts it) and non-manifold vertices.

## UVs

`check uv --texture-size N|WxH --padding PIXELS` reads `TEXCOORD_0`. Both options are required: every UV measure is in pixels of that texture, up to 8192 on the longest side.

- Stretch follows Sander, Snyder, Gortler and Hoppe, "Texture mapping progressive meshes" (2001), normalised by √(surface area / texture area) of the whole asset, so a uniform unwrap reports 1 whatever its scale.
- Two islands that only touch do not overlap. `overlappingIslandPairs` is a lower bound once six islands share a pixel.
- Not measured: an island folded over itself, the gap to the texture border, overlap outside 0 to 1 (UVs are not wrapped), and an island too thin to cover a pixel centre.

## Textures

`check texture` takes PNG files, models, or both; from a model it reads the embedded base colour maps and counts its materials. The palette file is a JSON list of `#rrggbb` colours. Distance is Euclidean in [Oklab](https://bottosson.github.io/posts/oklab/): 0 is the same colour, 1 is black to white. Fully transparent pixels are skipped.

One material per asset is `--threshold maxMaterials=1` on the model.

PNG files with fewer than 8 bits per channel and no palette, or with one colour marked transparent, are refused. A model that requires a glTF extension is refused with a message naming it.

## Render against concept

`check silhouette RENDER.png CONCEPT.png` compares two images of the same size, from the same camera. A pixel is inside a silhouette when its alpha is at least `--alpha-cutoff` (0 to 255, default 128). `iou` is 1 for the same shape and 0 for shapes that do not touch. With `--palette`, `paletteHistogramDistance` is 0 for the same mix of palette colours and 1 for none in common.

## LODs

`check lod LOD0 LOD1...` takes one file per level, LOD 0 first, with `--budgets` giving one triangle budget per file. It also counts lower levels that lost the UVs or the skin weights LOD 0 has.
