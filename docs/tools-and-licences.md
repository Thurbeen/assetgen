# Tools and licences

Which models and tools the design uses, which it excludes and why, the three 3D routes, and how quality is measured. Versions and licences were read from their sources on 15 December 2026. No model was run for the design, so every quality statement about a model is a judgement until the bake-off in [unit 8](plan.md#the-17-units) measures it.

## Licences decide the shortlist

The owner is in the EU and the game may be sold.

- Every open Hunyuan3D model (2.0, 2mv, 2.1, Omni, Part), UltraShape, BPT and HY-Motion carry Tencent's community licence, which states it does not apply in the EU, UK or South Korea.
- Hunyuan3D 2.5 and later are not open weights.
- MeshAnything V2, PartPacker, SeqTex and RigAnything are non-commercial.
- Stability's models are free only under $1M yearly revenue and are gated.

One more trap: TRELLIS.2 and Pixal3D are MIT, but their default pipelines install NVIDIA's nvdiffrast and nvdiffrec, which are non-commercial. The plan avoids them by baking textures in Blender. Whether the models run cleanly without them is unverified and is the first check of unit 10.

## Models that pass the licence filter

| Stage | Model | Licence | VRAM | Note |
| --- | --- | --- | --- | --- |
| Image | [FLUX.2 klein 4B](https://huggingface.co/black-forest-labs/FLUX.2-klein-4B), distilled | Apache-2.0 | runs nf4 on an 8 GB card at 4 steps, 6.4 GiB peak allocated | Home previews (nf4), at revision `e7b7dc27f91deacad38e78976d1f2b499d76a294`, guidance 1.0. |
| Image | [FLUX.2 klein base 4B](https://huggingface.co/black-forest-labs/FLUX.2-klein-base-4B) | Apache-2.0 | the size of klein 4B; not run here | The HQ redraw of batch A (rented) and the turn adapter's base, at revision `a3b4f4849157f664bdbc776fd7453c2783562f4d`, guidance 4.0. An adapter trained on base 4B loads on either. FLUX.2 klein 9B is under the FLUX Non-Commercial License and is excluded. |
| Shape | [Pixal3D](https://github.com/TencentARC/Pixal3D) (multi-view code, September 2026) | MIT code and weights | TRELLIS.2 class; not verified | First choice: takes the approved front, side and back views. Dense output, needs retopology. |
| Shape | [TRELLIS.2-4B](https://github.com/microsoft/TRELLIS.2) | MIT | 24 GB or more | Single image. Published speed on an H100: 3 s at 512³, 17 s at 1024³, 60 s at 1536³. |
| Shape | [Hi3DGen / Stable3DGen](https://github.com/Stable-X/Stable3DGen) | MIT, NVIDIA parts removed | not verified | Geometry only. The fallback with no licence caveat. |
| Texture | Pixal3D or TRELLIS.2 texturing | MIT, same caveat | 24 GB or more | PBR from mesh plus image; re-baked onto our UVs. |
| Texture | [MV-Adapter](https://github.com/huanngzh/MV-Adapter) | Apache-2.0, SDXL base | under 10 GB with SD 2.1 adapters | Colour only, lighting baked in. Accepts a style checkpoint, so it suits a hand-painted look. |
| Texture | [Material Anything](https://github.com/3DTopia/MaterialAnything) | MIT | not verified | Derives roughness and metallic for an albedo-only mesh. |
| Learned retopology | [DeepMesh](https://github.com/zhaorw02/DeepMesh) | Apache-2.0 code, MIT weights | not verified | Can leave holes; no symmetry or exact budget. An experiment, not the plan. |
| Rigging | [UniRig](https://github.com/VAST-AI-Research/UniRig) | MIT | not verified | Emits a new skeleton per asset, which breaks shared clips. Kept for odd creatures only. |
| Motion | Kimodo SOMA-RP v1.2 (NVIDIA) | Apache-2.0 code, NVIDIA Open Model weights | not verified | The only text-to-motion model found with clean commercial terms. Needs retargeting from its 77-joint skeleton. |

Excluded for training-data licence: MDM, MoMask, T2M-GPT and MotionGPT (HumanML3D and AMASS are non-commercial); GVHMR and MotionStreamer (licence excludes entertainment animation).

Safe clip sources: Quaternius Universal Animation Library (CC0), CMU mocap, 100STYLE (CC BY 4.0).

## Tools around the models

| Job | Tool and version | Licence | Called from |
| --- | --- | --- | --- |
| Clean, weld, prune, inspect | glTF-Transform 4.5.1 | MIT | Node |
| Manifold check | manifold-3d 4.0.0, plus our own half-edge pass | Apache-2.0 | Node (WASM) |
| Format check | glTF-Validator 2.0.0-dev.3.10 | Apache-2.0 | Node |
| Retopology of AI meshes | QuadWild-BiMDF v0.0.2, built without Gurobi and Blossom5 ([retopology](retopology.md)); AutoRemesher 1.2.0 and Blender planar decimate as alternatives | GPL-3.0, separate process / MIT / GPL | CLI in a container |
| UV unwrap | xatlas through glTF-Transform; Blender minimum-stretch (SLIM) | MIT / GPL | Node / Blender worker |
| Bake high to low | Blender Cycles, 5.3.1 (the design proposed 5.2 LTS; [ruling](blender-worker.md#rulings)) | GPL, separate process | Blender worker |
| LODs | meshoptimizer 1.3 `simplifyWithAttributes` | MIT | Node (WASM) |
| Texture compression | KTX-Software 4.4.2, or Godot's importer | Apache-2.0 | CLI |
| Collision | CoACD 1.0.14; Godot's bundled V-HACD | MIT / BSD-3 | CLI / Godot |
| Skin weights | Blender data transfer; robust skin weights transfer | GPL / MIT | Blender worker |
| Import and preview | Godot 4.7.2 headless (4.8 shipped on 10 December; the game stays on 4.7) | MIT | CLI |
| Cutout | BiRefNet ONNX on ONNX Runtime (onnxruntime-node 1.31.1, CPU or CUDA); weights pinned in [cutout](cutout.md#the-weights) | MIT | Node |

QuadWild-BiMDF is GPL-3.0: assetsmith only runs it as a separate CLI process in its own container and reads the OBJ file it writes. None of its code is linked into or imported by assetsmith.

Godot's automatic LODs are on by default and its docs warn about skinned meshes, so the pipeline ships its own LODs and turns the automatic ones off for rigged assets.

## Three 3D routes

| Route | Strength | Weakness | Fits |
| --- | --- | --- | --- |
| **Code-authored** on the shared rigs | Clean topology by construction, exact triangle budget, shared rig and clips, files of 94 to 205 KB. Judged best in the study. | Stiff shapes, mitt hands, weak fur and cloth, flat colours, 11 to 28 materials. Look rejected twice on one character. 110k to 130k agent tokens per character. | Characters, if the look problem is solved. |
| **AI mesh**, retopology, bake | Organic shape and painted detail taken from the concept. No authoring per asset. | Dense triangle soup, no symmetry, arbitrary topology at joints. The TripoSG version was rejected; the study blamed decimation and projection, which this route replaces with retopology and baking. Unproven. | Rigid assets: props, weapons, armour, tiles. |
| **Hybrid**: AI mesh as reference, code or retopo for the final mesh, AI texture baked on | Addresses the code route's two measured weaknesses (proportions and backs come from a real 3D reference; texture replaces flat colours) while keeping its clean mesh and rig. | The most moving parts. Never run. | Characters. |

The design recommends hybrid for characters and creatures (the kinds a project config marks `animated`), AI mesh with retopology for rigid assets, and a bake-off on six approved assets (two characters, two props, a weapon, a tile) across all three routes before committing. The bake-off produces the first measured numbers and the first side-by-side for the owner to judge. The owner chose the bake-off; see [decisions](decisions.md#what-the-owner-decided).

## Measuring quality

| Layer | Measure | How |
| --- | --- | --- |
| Mesh | Non-manifold edges, boundary edges, degenerate triangles, self-intersections, triangle count against the class budget per LOD, left-right symmetry error, part and material count | Half-edge pass in TypeScript, manifold-3d, Blender BVH overlap for intersections |
| UVs | L2 and L∞ stretch from the per-triangle UV-to-3D Jacobian, texel density and its spread, overlap, island padding in pixels | TypeScript, rasterised UV islands |
| Texture | Distance to the game palette, baked-in lighting (luminance against the normal), seam contrast, atlas resolution | TypeScript over the baked maps |
| Rig and clips | Unweighted vertices, influences per vertex, inverted faces and volume change over a pose sweep, foot slide, loop continuity | Blender worker |
| Against the concept | Silhouette overlap per view between the render and the approved cutout, taken with the same camera; palette histogram distance; image-embedding similarity | Workbench renders, TypeScript, an ONNX image encoder |
| In the engine | Import warnings, draw calls, file size, frame cost of a hex full of the asset | Godot headless |
| Judgement | QA agent on a contact sheet of concept beside render, then the owner | Fleet Task, dashboard |

Every number is stored on the stage record, shown in the dashboard and trended per route, so "better" becomes a comparison between rounds. Thresholds start from the existing characters (2,320 to 6,698 triangles) and are set from the bake-off. The design proposes no number that was not measured.
