from dataclasses import dataclass, field
from typing import Any

from .pins import (
    BIREFNET_MATTE,
    DINO_HUGE,
    DINO_LARGE,
    DIRECT3D_DIFFUSION,
    MOGE_2,
    TRELLIS_DIFFUSION,
    TRELLIS_SHAPE_VAE,
    TRELLIS_TEXTURE_VAE,
    ModelFile,
    ModelName,
)

type Link = list[str | int]
type Node = dict[str, Any]
type Graph = dict[str, Node]

PICTURE_FILE = "picture.png"
COARSE_FILE = "3d/coarse.glb"
TEXTURE_SIDE = 4096
TRELLIS_PICTURE_SIDE = 1024
DIRECT3D_PICTURE_SIDE = 1536
BLACK = "#000000"


@dataclass(frozen=True)
class Asked:
    model: ModelName
    seed: int
    resolution: int
    triangles: int
    cut_out: bool


@dataclass
class Workflow:
    graph: Graph = field(default_factory=dict)
    saved: dict[str, str] = field(default_factory=dict)

    def add(self, name: str, node: str, **inputs: Any) -> Link:
        self.graph[name] = {"class_type": node, "inputs": inputs}
        return [name, 0]

    def save_mesh(self, name: str, mesh: Link) -> None:
        self.add(f"save_{name}", "SaveGLB", mesh=mesh, filename_prefix=name)
        self.saved[f"save_{name}"] = f"{name}.glb"

    def save_image(self, name: str, image: Link) -> None:
        self.add(f"save_{name}", "SaveImage", images=image, filename_prefix=name)
        self.saved[f"save_{name}"] = f"{name}.png"


def second(link: Link) -> Link:
    return [link[0], 1]


def third(link: Link) -> Link:
    return [link[0], 2]


def subject_of(flow: Workflow, asked: Asked) -> tuple[Link, Link]:
    picture = flow.add("picture", "LoadImage", image=PICTURE_FILE)
    if asked.cut_out:
        return picture, flow.add("subject", "InvertMask", mask=second(picture))
    matte = flow.add("matte_model", "LoadBackgroundRemovalModel", bg_removal_name=BIREFNET_MATTE.name)
    return picture, flow.add("subject", "RemoveBackground", bg_removal_model=matte, image=picture, resolution=1024)


def crop(flow: Workflow, name: str, image: Link, mask: Link, side: int) -> Link:
    return flow.add(
        name,
        "ImageCropToMask",
        images=image,
        masks=mask,
        width=side,
        height=side,
        pad_factor=1.0,
        grow_mask=0,
        background=BLACK,
    )


def sample(
    flow: Workflow, name: str, model: Link, stage: Link, latent: Link, asked: Asked, **settings: float | str
) -> Link:
    return flow.add(
        name,
        "KSampler",
        model=model,
        positive=stage,
        negative=second(stage),
        latent_image=latent,
        seed=asked.seed,
        denoise=1.0,
        **settings,
    )


def diffusion_model(flow: Workflow, name: str, file: ModelFile) -> Link:
    return flow.add(name, "UNETLoader", unet_name=file.name, weight_dtype="default")


def reduced(flow: Workflow, mesh: Link, asked: Asked) -> Link:
    fewer = flow.add("reduce", "DecimateMesh", mesh=mesh, target_face_count=asked.triangles, placement_mode="midpoint")
    return flow.add("smooth_normals", "MeshSmoothNormals", mesh=fewer, crease_angle=180.0)


def trellis(asked: Asked) -> Workflow:
    flow = Workflow()
    picture, mask = subject_of(flow, asked)
    cropped = crop(flow, "crop", picture, mask, TRELLIS_PICTURE_SIDE)
    encoder = flow.add("encoder", "CLIPVisionLoader", clip_name=DINO_LARGE.name)
    condition = flow.add("condition", "Trellis2Conditioning", clip_vision_model=encoder, image=cropped)
    model = diffusion_model(flow, "diffusion", TRELLIS_DIFFUSION)
    shape_vae = flow.add("shape_vae", "VAELoader", vae_name=TRELLIS_SHAPE_VAE.name)
    texture_vae = flow.add("texture_vae", "VAELoader", vae_name=TRELLIS_TEXTURE_VAE.name)

    early = flow.add("structure_guidance", "CFGOverride", model=model, cfg=1.0, start_percent=0.667, end_percent=1.0)
    early = flow.add("structure_rescale", "RescaleCFG", model=early, multiplier=0.7)
    early = flow.add("structure_shift", "ModelSamplingSD3", model=early, shift=5.0)
    empty = flow.add("empty_structure", "EmptyTrellis2LatentStructure", batch_size=1)
    structure = sample(
        flow, "structure", early, condition, empty, asked, steps=12, cfg=7.5, sampler_name="euler", scheduler="normal"
    )
    voxels = flow.add(
        "decode_structure", "VaeDecodeStructureTrellis2", samples=structure, vae=shape_vae, resolution="32"
    )

    guided = flow.add("shape_guidance", "CFGOverride", model=model, cfg=1.0, start_percent=0.769, end_percent=1.0)
    guided = flow.add("shape_rescale", "RescaleCFG", model=guided, multiplier=0.5)
    low = flow.add(
        "shape_512_stage", "Trellis2ShapeStage", positive=condition, negative=second(condition), voxel=voxels
    )
    low_shape = sample(
        flow, "shape_512", guided, low, third(low), asked, steps=20, cfg=7.5, sampler_name="euler", scheduler="normal"
    )
    high = flow.add(
        "shape_stage",
        "Trellis2UpsampleStage",
        positive=low,
        negative=second(low),
        shape_latent=low_shape,
        vae=shape_vae,
        target_resolution=asked.resolution,
    )
    shape = sample(
        flow, "shape", guided, high, third(high), asked, steps=12, cfg=7.5, sampler_name="euler", scheduler="simple"
    )
    full = flow.add("decode_shape", "VaeDecodeShapeTrellis", samples=shape, vae=shape_vae)
    flow.save_mesh("full_mesh", full)

    paint = flow.add("texture_stage", "Trellis2TextureStage", positive=high, negative=second(high), shape_latent=shape)
    painted = sample(
        flow, "texture", model, paint, third(paint), asked, steps=12, cfg=1.0, sampler_name="euler", scheduler="normal"
    )
    colours = flow.add(
        "decode_texture",
        "VaeDecodeTextureTrellis",
        samples=painted,
        vae=texture_vae,
        shape_subdivides=second(full),
    )

    closed = flow.add(
        "remesh",
        "RemeshMesh",
        mesh=full,
        resolution=768,
        sign_mode="solid",
        **{"sign_mode.fill": 20.0, "sign_mode.qef": False},
        band=1.0,
        project_back=0.0,
        fix_poles=False,
        smooth_iters=20,
        drop_small_components=0.01,
        precluster_max_verts=20_000_000,
    )
    coarse = reduced(flow, closed, asked)
    flow.save_mesh("coarse", coarse)
    unwrapped = flow.add(
        "unwrap",
        "UnwrapMesh",
        mesh=coarse,
        segmenter="pec",
        resolution=TEXTURE_SIDE,
        padding=1,
        weld_distance=0.0002,
    )
    colour = flow.add(
        "bake_colour",
        "BakeTextureFromVoxel",
        mesh=unwrapped,
        voxel_colors=colours,
        texture_size=TEXTURE_SIDE,
        reference_mesh=full,
    )
    relief = flow.add(
        "bake_relief",
        "BakeNormalMapFromMesh",
        low_poly=unwrapped,
        high_poly=closed,
        resolution=TEXTURE_SIDE,
        cage_distance=0.05,
        ignore_backfaces=True,
    )
    textured = flow.add(
        "apply_textures",
        "ApplyTextureToMesh",
        mesh=unwrapped,
        base_color=colour,
        metallic=second(colour),
        roughness=third(colour),
        normal_map=relief,
    )
    flow.save_mesh("mesh", textured)
    flow.save_image("base_color", colour)
    flow.save_image("metallic", second(colour))
    flow.save_image("roughness", third(colour))
    flow.save_image("relief", relief)
    return flow


def direct3d(asked: Asked) -> Workflow:
    flow = Workflow()
    picture, mask = subject_of(flow, asked)
    cropped = crop(flow, "crop", picture, mask, DIRECT3D_PICTURE_SIDE)
    shown_mask = flow.add("subject_image", "MaskToImage", mask=mask)
    cropped_mask = crop(flow, "crop_subject", shown_mask, mask, DIRECT3D_PICTURE_SIDE)
    front_mask = flow.add("front_mask", "ImageToMask", image=cropped_mask, channel="red")

    geometry_model = flow.add("geometry_model", "LoadMoGeModel", model_name=MOGE_2.name)
    geometry = flow.add(
        "geometry",
        "MoGeInference",
        moge_model=geometry_model,
        image=cropped,
        resolution_level=9,
        fov_x_degrees=0.0,
        batch_size=1,
        force_projection=True,
        apply_mask=True,
        refine_steps=0,
    )
    normals = flow.add("normals", "MoGeRender", moge_geometry=geometry, output="normal_opengl")
    flow.save_image("normal_map", normals)

    file = flow.add("coarse_file", "Load3DAdvanced", model_file=COARSE_FILE, viewport_state={}, width=1024, height=1024)
    coarse = flow.add("coarse", "Get3DComponents", model_3d=file)
    encoder = flow.add("encoder", "CLIPVisionLoader", clip_name=DINO_HUGE.name)
    grids = [grid for grid in DIRECT3D_DIFFUSION if grid <= asked.resolution]
    stage: Link = []
    refined: Link = []
    for grid in grids:
        stage = (
            flow.add(
                f"stage_{grid}",
                "Direct3DV3UpsampleStage",
                positive=stage,
                samples=refined,
                resolution=str(grid),
            )
            if refined
            else flow.add(
                f"stage_{grid}",
                "Direct3DV3Conditioning",
                clip_vision=encoder,
                resolution=str(grid),
                mesh=coarse,
                front_image=normals,
                front_mask=front_mask,
            )
        )
        model = diffusion_model(flow, f"diffusion_{grid}", DIRECT3D_DIFFUSION[grid])
        guided = flow.add(f"guidance_{grid}", "CFGOverride", model=model, cfg=4.0, start_percent=0.1, end_percent=0.9)
        refined = sample(
            flow,
            f"refine_{grid}",
            guided,
            stage,
            third(stage),
            asked,
            steps=15,
            cfg=1.0,
            sampler_name="lcm",
            scheduler="simple",
        )
    full = flow.add("decode", "Direct3DV3Decode", samples=refined)
    flow.save_mesh("full_mesh", full)
    flow.save_mesh("mesh", reduced(flow, full, asked))
    return flow


def workflow_of(asked: Asked) -> Workflow:
    return trellis(asked) if asked.model == "trellis-2" else direct3d(asked)
