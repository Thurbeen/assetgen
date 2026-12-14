import functools
import json
from pathlib import Path

import gradio as gr

from . import asset, profiles, runner
from .errors import AssetError

IMAGES = [
    ("concept/concept.png", "concept"),
    ("views/concept_back.png", "back view"),
    ("views/concept_left.png", "left view"),
    ("views/concept_right.png", "right view"),
    ("cutout/cutout.png", "cutout"),
    ("game/preview_front.png", "render front"),
    ("game/preview_three_quarter.png", "render three-quarter"),
    ("game/preview_side.png", "render side"),
    ("game/preview_back.png", "render back"),
    ("review/review_front.png", "review front"),
    ("review/review_three_quarter.png", "review three-quarter"),
    ("review/review_side.png", "review side"),
    ("review/review_back.png", "review back"),
]


def launch(root: Path | None, port: int) -> None:
    base = root or asset.data_root()
    base.mkdir(parents=True, exist_ok=True)
    allowed = [base, *([] if root else asset.configured_roots().values())]
    build(root).launch(server_port=port, allowed_paths=[str(p.resolve()) for p in allowed])


def assets_in(root: Path | None) -> list[str]:
    known = asset.catalogue(root)
    return sorted(known, key=lambda key: known[key].stat().st_mtime, reverse=True)


def shown_errors(handler):
    @functools.wraps(handler)
    def guarded(*args):
        try:
            return handler(*args)
        except (AssetError, json.JSONDecodeError) as error:
            raise gr.Error(str(error))

    return guarded


def show(root: Path | None, name: str | None):
    if not name:
        return [], None, None, "", "{}", ""
    folder = asset.find(Path(name), root)
    state = asset.load(folder)
    images = [(str(folder / f), label) for f, label in IMAGES if (folder / f).exists()]
    raw = folder / "shape" / "raw_preview.glb"
    game = asset.path(folder, "game.glb")
    status = "\n".join(
        f"{stage:8} {info['status']:8} {info.get('seconds') or '':>6} s  {json.dumps(info.get('metrics') or {})[:300]}"
        for stage, info in state["stages"].items()
    )
    logs = "".join(
        runner.log_path(folder, stage).read_text()[-3000:]
        for stage in asset.STAGES
        if runner.log_path(folder, stage).exists()
    )
    return (
        images,
        str(raw) if raw.exists() else None,
        str(game) if game.exists() else None,
        status,
        json.dumps(state["params"], indent=2),
        logs[-6000:],
    )


def build(root: Path | None) -> gr.Blocks:
    with gr.Blocks(title="assetgen") as app:
        gr.Markdown("## assetgen: prompt or concept image to game-ready 3D")
        with gr.Row():
            with gr.Column(scale=1):
                picked = gr.Dropdown(assets_in(root), label="Asset", value=next(iter(assets_in(root)), None))
                refresh = gr.Button("Refresh list")
                with gr.Accordion("New asset", open=not assets_in(root)):
                    name = gr.Textbox(label="Name")
                    prompt = gr.Textbox(
                        label="Prompt", lines=3, placeholder="a stocky dwarf blacksmith with a leather apron"
                    )
                    source = gr.Image(label="Concept image (optional)", type="filepath")
                    profile = gr.Dropdown(profiles.names(), value="generic", label="Profile")
                    create = gr.Button("Create", variant="primary")
                params = gr.Code(label="Params (edit, then save; later stages go stale)", language="json")
                save = gr.Button("Save params")
                with gr.Row():
                    stage = gr.Dropdown(list(asset.STAGES), value="concept", label="Stage")
                    only = gr.Button("Run this stage")
                    onward = gr.Button("Run from here", variant="primary")
            with gr.Column(scale=2):
                gallery = gr.Gallery(label="Images", columns=4, height=520)
                with gr.Row():
                    raw = gr.Model3D(label="Raw mesh (shape)", height=420)
                    game = gr.Model3D(label="Game-ready (game)", height=420)
                status = gr.Textbox(label="Stages", lines=6)
                log = gr.Textbox(label="Log", lines=10, max_lines=20)

        outputs = [gallery, raw, game, status, params, log]

        @shown_errors
        def on_create(n, p, src, prof):
            if not n:
                raise AssetError("give the asset a name")
            folder = asset.create(root, n, p or "", prof, [], Path(src) if src else None)
            return gr.Dropdown(choices=assets_in(root), value=f"{asset.load(folder)['project']}/{folder.name}")

        @shown_errors
        def on_save(n, text):
            if not n:
                raise AssetError("pick an asset first")
            asset.replace_params(asset.find(Path(n), root), json.loads(text))
            return show(root, n)

        @shown_errors
        def on_run(n, s, onward_run):
            if not n:
                raise AssetError("pick an asset first")
            if onward_run:
                runner.run_from(asset.find(Path(n), root), s)
            else:
                runner.run_stage(asset.find(Path(n), root), s)
            return show(root, n)

        @shown_errors
        def on_pick(n):
            return show(root, n)

        picked.change(on_pick, picked, outputs)
        refresh.click(lambda: gr.Dropdown(choices=assets_in(root)), None, picked)
        create.click(on_create, [name, prompt, source, profile], picked)
        save.click(on_save, [picked, params], outputs)
        only.click(
            lambda n, s: on_run(n, s, False), [picked, stage], outputs, concurrency_id="gpu", concurrency_limit=1
        )
        onward.click(
            lambda n, s: on_run(n, s, True), [picked, stage], outputs, concurrency_id="gpu", concurrency_limit=1
        )
        app.load(on_pick, picked, outputs)
    return app
