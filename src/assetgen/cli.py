"""assetgen: local text or image to game-ready 3D asset.

Every command prints JSON on stdout, so a script or a Claude Code session can drive it.

  assetgen new <name> --prompt "a dwarf blacksmith" [--image concept.png] [--profile peon-kin] [--set game.triangles=6000]
  assetgen new <name> --route code [--prompt ..] [--image ..] [--profile ..] [--set paths.game=../my-game]
  assetgen run <asset dir> [--from shape] [--to game]
  assetgen stage <stage> <asset dir> [--set shape.seed=7]
  assetgen show <asset dir>
  assetgen inspect <asset dir> --colour-by-height | --colour-by-facing
  assetgen page <asset dir> [--out page.html] [--extra old=old.glb]
  assetgen profiles
  assetgen setup [--models flux2-klein-4b z-image-turbo]
  assetgen ui [--work work] [--port 7860]

Image route (default), in order: concept (text or image -> concept.png), views (-> concept_back|left|right.png),
cutout (-> cutout*.png), shape (-> raw.glb), game (-> game.glb and previews).
Code route: concept, model (runs model.py in Blender -> model.glb), review (-> review_*.png, clip_<name>.png).
Outputs live in the asset dir next to asset.json, which holds the params, status, metrics and timings of each stage.
"""

import argparse
import json
import sys
from pathlib import Path

from . import asset, profiles, runner
from .errors import AssetError


def main(argv=None) -> None:
    try:
        command(argv)
    except AssetError as error:
        sys.exit(f"assetgen: {error}")


def command(argv=None) -> None:
    parser = argparse.ArgumentParser(
        prog="assetgen", description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter
    )
    commands = parser.add_subparsers(dest="command", required=True)

    new = commands.add_parser("new", help="create an asset folder")
    new.add_argument("name")
    new.add_argument("--prompt", default="")
    new.add_argument("--image", type=Path, help="a concept image to start from instead of a prompt")
    new.add_argument("--profile", default="generic", choices=profiles.names())
    new.add_argument("--route", default="image", choices=asset.ROUTES, help="image: image to 3D; code: a model.py")
    new.add_argument("--work", type=Path, default=Path("work"))
    new.add_argument("--set", action="append", default=[], metavar="STAGE.KEY=VALUE")
    new.add_argument("--run", action="store_true", help="run every stage after creating it")

    run = commands.add_parser("run", help="run stages in order")
    run.add_argument("dir", type=Path)
    run.add_argument("--from", dest="first", default="concept", choices=asset.STAGES)
    run.add_argument("--to", dest="last", choices=asset.STAGES, help="default: the route's last stage")

    stage = commands.add_parser("stage", help="run one stage, with optional param changes")
    stage.add_argument("stage", choices=asset.STAGES)
    stage.add_argument("dir", type=Path)
    stage.add_argument("--set", action="append", default=[], metavar="STAGE.KEY=VALUE")

    show = commands.add_parser("show", help="print an asset's manifest")
    show.add_argument("dir", type=Path)

    inspect = commands.add_parser("inspect", help="measure the game model")
    inspect.add_argument("dir", type=Path)
    inspect.add_argument("--colour-by-height", action="store_true")
    inspect.add_argument("--colour-by-facing", action="store_true")

    page = commands.add_parser("page", help="write one self-contained HTML viewer of model.glb")
    page.add_argument("dir", type=Path)
    page.add_argument("--out", type=Path, help="default: <asset dir>/page.html")
    page.add_argument("--extra", action="append", default=[], metavar="NAME=PATH.glb", help="another glb to compare")

    commands.add_parser("profiles", help="list profiles and their params")

    setup = commands.add_parser("setup", help="fetch the TripoSG code and every model's weights")
    setup.add_argument("--models", nargs="+", default=["flux2-klein-4b"], help="concept models to fetch")

    ui = commands.add_parser("ui", help="start the web interface")
    ui.add_argument("--work", type=Path, default=Path("work"))
    ui.add_argument("--port", type=int, default=7860)

    args = parser.parse_args(argv)
    log = lambda line: print(line, end="", file=sys.stderr)
    if args.command == "new":
        folder = asset.create(args.work, args.name, args.prompt, args.profile, args.set, args.image, args.route)
        state, ran = runner.run_from(folder, "concept", log=log) if args.run else (asset.load(folder), [])
        emit(folder, state, ran)
    elif args.command == "run":
        emit(args.dir, *runner.run_from(args.dir, args.first, args.last, log=log))
    elif args.command == "stage":
        if args.set:
            asset.set_params(args.dir, args.set)
        emit(args.dir, runner.run_stage(args.dir, args.stage, log=log), [args.stage])
    elif args.command == "show":
        emit(args.dir, asset.load(args.dir), [])
    elif args.command == "inspect":
        from . import inspect as measure

        glb = args.dir / "game.glb"
        print(json.dumps(measure.colour_by_facing(glb) if args.colour_by_facing else measure.colour_by_height(glb)))
    elif args.command == "page":
        from . import page as viewer

        extras = dict(extra_glb(text) for text in args.extra)
        print(json.dumps({"page": str(viewer.write(args.dir, args.out, extras).resolve())}))
    elif args.command == "profiles":
        print(json.dumps({name: profiles.load(name) for name in profiles.names()}, indent=2))
    elif args.command == "setup":
        from . import setup as installer

        print(json.dumps(installer.run(args.models), indent=2))
    elif args.command == "ui":
        from . import ui as interface

        interface.launch(args.work, args.port)


def extra_glb(text: str) -> tuple[str, Path]:
    name, _, path = text.partition("=")
    if not name or not path:
        raise AssetError(f"--extra wants name=path.glb, got {text!r}")
    return name, Path(path)


def emit(folder: Path, state: dict, ran: list[str]) -> None:
    print(json.dumps({"dir": str(Path(folder).resolve()), **state}, indent=2))
    failed = [s for s in ran if state["stages"][s]["status"] == "failed"]
    if failed:
        sys.exit(
            f"stage {failed[0]} failed: {state['stages'][failed[0]]['metrics'].get('error')}; see {Path(folder) / failed[0]}.log"
        )


if __name__ == "__main__":
    main()
