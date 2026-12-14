"""assetgen: local text or image to game-ready 3D asset.

Every command prints JSON on stdout, so a script or a Claude Code session can drive it.

  assetgen new <name> --prompt "a dwarf blacksmith" [--image concept.png] [--profile peon-kin] [--project ..] [--set game.triangles=6000]
  assetgen new <name> --route code [--prompt ..] [--image ..] [--profile ..] [--set paths.game=../my-game]
  assetgen run <asset> [--from shape] [--to game]
  assetgen stage <stage> <asset> [--set shape.seed=7]
  assetgen show <asset>
  assetgen verify <asset>
  assetgen inspect <asset> --colour-by-height | --colour-by-facing
  assetgen page <asset> [--out page.html] [--extra old=old.glb]
  assetgen profiles
  assetgen setup [--models flux2-klein-4b z-image-turbo]
  assetgen ui [--port 7860]

Every asset lives in <root>/<project>/<asset>/. The root is --root, else $ASSETGEN_DATA, else
$XDG_DATA_HOME/assetgen (~/.local/share/assetgen). A project with a root in the user config
($ASSETGEN_CONFIG or ~/.config/assetgen/config.toml: [projects.<name>] root = "...") keeps its assets
in <that root>/<asset>/ unless --root is given. <asset> is a folder holding asset.json, <project>/<asset> or <asset>.
Image route (default), in order: concept (text or image -> concept.png), views (-> concept_back|left|right.png),
cutout (-> cutout*.png), shape (-> raw.glb), game (-> game.glb and previews).
Code route: concept, model (runs model.py in Blender -> model.glb), review (-> review_*.png, clip_<name>.png).
Each stage writes into <asset>/<stage>/. asset.json holds the params, status, metrics, timings, models and the
sha256 of every file of each stage; `verify` checks them.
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
    rooted = argparse.ArgumentParser(add_help=False)
    rooted.add_argument("--root", type=Path, default=None, help="default: $ASSETGEN_DATA or ~/.local/share/assetgen")

    new = commands.add_parser("new", parents=[rooted], help="create an asset folder")
    new.add_argument("name")
    new.add_argument("--prompt", default="")
    new.add_argument("--image", type=Path, help="a concept image to start from instead of a prompt")
    new.add_argument("--profile", default="generic", choices=profiles.names())
    new.add_argument("--route", default="image", choices=asset.ROUTES, help="image: image to 3D; code: a model.py")
    new.add_argument("--project", help="default: the profile's store.project")
    new.add_argument("--set", action="append", default=[], metavar="STAGE.KEY=VALUE")
    new.add_argument("--run", action="store_true", help="run every stage after creating it")

    run = commands.add_parser("run", parents=[rooted], help="run stages in order")
    run.add_argument("dir", type=Path)
    run.add_argument("--from", dest="first", default="concept", choices=asset.STAGES)
    run.add_argument("--to", dest="last", choices=asset.STAGES, help="default: the route's last stage")

    stage = commands.add_parser("stage", parents=[rooted], help="run one stage, with optional param changes")
    stage.add_argument("stage", choices=asset.STAGES)
    stage.add_argument("dir", type=Path)
    stage.add_argument("--set", action="append", default=[], metavar="STAGE.KEY=VALUE")

    show = commands.add_parser("show", parents=[rooted], help="print an asset's manifest")
    show.add_argument("dir", type=Path)

    verify = commands.add_parser("verify", parents=[rooted], help="recompute every recorded sha256")
    verify.add_argument("dir", type=Path)

    inspect = commands.add_parser("inspect", parents=[rooted], help="measure the game model")
    inspect.add_argument("dir", type=Path)
    inspect.add_argument("--colour-by-height", action="store_true")
    inspect.add_argument("--colour-by-facing", action="store_true")

    page = commands.add_parser(
        "page", parents=[rooted], help="write a single-file HTML viewer of model.glb (three.js from jsDelivr)"
    )
    page.add_argument("dir", type=Path)
    page.add_argument("--out", type=Path, help="default: <asset>/page/page.html")
    page.add_argument("--extra", action="append", default=[], metavar="NAME=PATH.glb", help="another glb to compare")

    commands.add_parser("profiles", help="list profiles and their params")

    setup = commands.add_parser("setup", help="fetch the TripoSG code and every model's weights")
    setup.add_argument("--models", nargs="+", default=["flux2-klein-4b"], help="concept models to fetch")

    ui = commands.add_parser("ui", parents=[rooted], help="start the web interface")
    ui.add_argument("--port", type=int, default=7860)

    args = parser.parse_args(argv)
    log = lambda line: print(line, end="", file=sys.stderr)
    root = getattr(args, "root", None)
    if getattr(args, "dir", None):
        args.dir = asset.find(args.dir, root)
    if args.command == "new":
        folder = asset.create(
            root, args.name, args.prompt, args.profile, args.set, args.image, args.route, args.project
        )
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
    elif args.command == "verify":
        report = asset.verify(args.dir)
        print(json.dumps(report, indent=2))
        if not report["ok"]:
            sys.exit(1)
    elif args.command == "inspect":
        from . import inspect as measure

        glb = asset.path(args.dir, "game.glb")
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

        interface.launch(root, args.port)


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
            f"stage {failed[0]} failed: {state['stages'][failed[0]]['metrics'].get('error')}; see {runner.log_path(folder, failed[0])}"
        )


if __name__ == "__main__":
    main()
