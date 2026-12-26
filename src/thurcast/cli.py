"""thurcast: local text or image to game-ready 3D asset.

Every command prints JSON on stdout, so a script or an agent can drive it.

  thurcast asset new <name> --prompt "a dwarf blacksmith" [--image concept.png] [--profile chibi] [--set game.triangles=6000]
               [--project project.json --kind KIND]
  thurcast asset run <asset dir> [--from shape] [--to game]
  thurcast asset stage <stage> <asset dir> [--set shape.seed=7]
  thurcast asset show <asset dir>
  thurcast asset rig-pose <asset dir> <approved image> [--view front|back|left|right]
  thurcast asset inspect <asset dir> --colour-by-height | --colour-by-facing
  thurcast asset guide <asset dir> [--proxy slab]
  thurcast profiles
  thurcast setup [--models flux2-klein-4b z-image-turbo]
  thurcast ui [--work work] [--port 7860]

The asset commands also answer without `asset` (thurcast new ...) until the next release.

The app's own commands work on the asset store the dashboard and the desktop app show. Each is listed
below with its verbs, and `thurcast <noun> --help` says what each verb does.

Stages, in order: concept (text or image -> concept.png), views (-> concept_back|left|right.png),
cutout (-> cutout*.png, from rig_pose*.png over the concept view each stands for),
shape (-> raw.glb), game (-> game.glb and previews). guide renders raw.glb, or a flat slab, as a grey
shape guide for each view (-> shape_<view>.png) and sets views.<view>_shape, so the next views run draws from it. Outputs live in the asset dir
next to asset.json, which holds the params, status, metrics and timings of each stage.
"""

import argparse
import json
import shutil
import subprocess
import sys
import textwrap
from pathlib import Path

from . import asset, compat, profiles, runner
from .errors import AssetError


def legacy_main() -> None:
    compat.warn_legacy_command()
    main()


APP_COMMANDS = {
    "capabilities": (),
    "status": (),
    "project": ("list", "show", "create"),
    "batch": ("list", "add", "run", "stop-waiting", "stop", "resume", "stop-after", "only", "rerun-params", "rerun"),
    "board": ("show",),
    "step": ("run",),
    "gate": ("list", "pick", "repick", "restore"),
    "review": ("approve", "redo", "pass"),
    "approve": ("undo",),
    "estimate": ("pick", "redo", "only"),
    "sheet": ("previews", "compare", "asset", "versions"),
    "settings": ("get", "set"),
    "idea": ("list", "add", "add-asset", "edit", "remove", "group", "ready", "unready", "pin", "unpin"),
    "direction": ("show", "draft", "propose", "confirm", "dismiss"),
    "final": ("queue", "report"),
    "rental": ("spend", "watchdog", "provider", "account", "order", "grant", "revoke", "on", "ceiling", "agent-cap"),
    "store": ("verify",),
}
APP_RUN_VERBS = ("list", "show")
APP_ASSET_VERBS = (
    "list",
    "steps",
    "versions",
    "current",
    "attach",
    "detach",
    "compare",
    "stills",
    "add-model",
    "regenerate",
    "requests",
    "request-dismiss",
    "create",
    "proposals",
    "propose",
    "edit-proposal",
    "create-listed",
    "dismiss",
    "go-on",
    "missing",
    "link",
    "unlink",
)
RENAMED_NOUNS = ("reference",)
REMOVED_NOUNS = ("pipeline",)
ASSET_COMMANDS = ("new", "run", "stage", "rig-pose", "show", "inspect", "guide")
APP_CLI = Path(__file__).resolve().parents[2] / "dashboard" / "src" / "launch.mjs"


APP_SWITCHES = (
    "--json",
    "--text",
    "--help",
    "-h",
    "--check",
    "--confirm-empty",
    "--wait-for-gpu",
    "--dry-run",
    "--hold",
    "--any-gpu",
    "--as-written",
    "--all",
    "--new-seed",
    "--sheet",
    "--newest",
)
APP_CRASHED = 3


def positionals(argv: list[str]) -> list[str]:
    words, skip_value = [], False
    for word in argv:
        if skip_value:
            skip_value = False
        elif word.startswith("-"):
            skip_value = word not in APP_SWITCHES and "=" not in word
        else:
            words.append(word)
    return words


def app_command(argv: list[str]) -> bool:
    noun, verb = (positionals(argv) + ["", ""])[:2]
    asks_help = any(word in ("--help", "-h") for word in argv)
    return (
        noun in APP_COMMANDS
        or noun in (*RENAMED_NOUNS, *REMOVED_NOUNS)
        or (noun == "asset" and verb in APP_ASSET_VERBS)
        or (noun == "run" and (verb in APP_RUN_VERBS or (not verb and asks_help)))
    )


def run_app_command(argv: list[str]) -> None:
    node = shutil.which("node")
    if not node:
        error = "the app commands need Node on the path"
        as_json = "--json" in argv or ("--text" not in argv and not sys.stdout.isatty())
        print(json.dumps({"error": error}) if as_json else f"{compat.NAME}: {error}", file=sys.stderr)
        sys.exit(APP_CRASHED)
    code = subprocess.run([node, str(APP_CLI), *argv], check=False).returncode
    sys.exit(APP_CRASHED if code < 0 else code)


def main(argv=None) -> None:
    argv = sys.argv[1:] if argv is None else list(argv)
    if app_command(argv):
        run_app_command(argv)
    if argv and argv[0] in ASSET_COMMANDS:
        compat.warn(f"{compat.NAME} {argv[0]} is deprecated, use {compat.NAME} asset {argv[0]}")
        argv = ["asset", *argv]
    try:
        command(argv)
    except AssetError as error:
        sys.exit(f"thurcast: {error}")


class WholeWords(argparse.RawDescriptionHelpFormatter):
    def _split_lines(self, text: str, width: int) -> list[str]:
        return textwrap.wrap(text, width, break_on_hyphens=False)


def command(argv=None) -> None:
    parser = argparse.ArgumentParser(prog="thurcast", description=__doc__, formatter_class=WholeWords)
    commands = parser.add_subparsers(dest="command", required=True)
    assets = commands.add_parser("asset", help=", ".join((*ASSET_COMMANDS, *APP_ASSET_VERBS))).add_subparsers(
        dest="asset_command", required=True
    )

    new = assets.add_parser("new", help="create an asset folder")
    new.add_argument("name")
    new.add_argument("--prompt", default="")
    new.add_argument("--image", type=Path, help="a concept image to start from instead of a prompt")
    new.add_argument("--profile", default="generic", choices=profiles.names())
    new.add_argument("--work", type=Path, default=Path("work"))
    new.add_argument("--set", action="append", default=[], metavar="STAGE.KEY=VALUE")
    new.add_argument("--project", type=Path, help="a project config whose view and pose rules build the prompts")
    new.add_argument("--kind", help="the asset's kind in the project config")
    new.add_argument("--run", action="store_true", help="run every stage after creating it")

    run = assets.add_parser("run", help="run stages in order")
    run.add_argument("dir", type=Path)
    run.add_argument("--from", dest="first", default="concept", choices=asset.STAGES)
    run.add_argument("--to", dest="last", default="game", choices=asset.STAGES)

    stage = assets.add_parser("stage", help="run one stage, with optional param changes")
    stage.add_argument("stage", choices=asset.STAGES)
    stage.add_argument("dir", type=Path)
    stage.add_argument("--set", action="append", default=[], metavar="STAGE.KEY=VALUE")

    rig_pose = assets.add_parser(
        "rig-pose",
        help="bring in an approved rig-pose image: the cutout and later stages build from it; go on with asset run --from cutout",
    )
    rig_pose.add_argument("dir", type=Path)
    rig_pose.add_argument("image", type=Path)
    rig_pose.add_argument("--view", default="front")

    show = assets.add_parser("show", help="print an asset's manifest")
    show.add_argument("dir", type=Path)

    inspect = assets.add_parser("inspect", help="measure the game model")
    inspect.add_argument("dir", type=Path)
    inspect.add_argument("--colour-by-height", action="store_true")
    inspect.add_argument("--colour-by-facing", action="store_true")

    shape_guide = assets.add_parser("guide", help="render a grey shape guide for each view from the proxy mesh")
    shape_guide.add_argument("dir", type=Path)
    shape_guide.add_argument("--proxy", choices=["mesh", "slab"], default="mesh")

    for verb in APP_ASSET_VERBS:
        assets.add_parser(verb, help=f"an app command: {compat.NAME} asset {verb} --help")

    commands.add_parser("profiles", help="list profiles and their params")

    setup = commands.add_parser("setup", help="fetch the TripoSG code and every model's weights")
    setup.add_argument("--models", nargs="+", default=["flux2-klein-4b"], help="concept models to fetch")

    ui = commands.add_parser("ui", help="start the web interface")
    ui.add_argument("--work", type=Path, default=Path("work"))
    ui.add_argument("--port", type=int, default=7860)

    for noun, verbs in {**APP_COMMANDS, "run": APP_RUN_VERBS}.items():
        commands.add_parser(noun, help=", ".join(verbs) or f"an app command: {compat.NAME} {noun} --help")

    args = parser.parse_args(argv)
    if args.command in (*APP_COMMANDS, "run") or getattr(args, "asset_command", None) in APP_ASSET_VERBS:
        parser.error(f"write the app command first, without a bare --: {compat.NAME} <noun> <verb>")
    if args.command == "asset":
        args.command = args.asset_command
    log = lambda line: print(line, end="", file=sys.stderr)
    if args.command == "new":
        folder = asset.create(
            args.work, args.name, args.prompt, args.profile, args.set, args.image, args.project, args.kind
        )
        state, ran = runner.run_from(folder, "concept", log=log) if args.run else (asset.load(folder), [])
        emit(folder, state, ran)
    elif args.command == "run":
        emit(args.dir, *runner.run_from(args.dir, args.first, args.last, log=log))
    elif args.command == "stage":
        if args.set:
            asset.set_params(args.dir, args.set)
        emit(args.dir, runner.run_stage(args.dir, args.stage, log=log), [args.stage])
    elif args.command == "rig-pose":
        emit(args.dir, asset.add_rig_pose(args.dir, args.image, args.view), [])
    elif args.command == "show":
        emit(args.dir, asset.load(args.dir), [])
    elif args.command == "inspect":
        from . import inspect as measure

        glb = args.dir / "game.glb"
        print(json.dumps(measure.colour_by_facing(glb) if args.colour_by_facing else measure.colour_by_height(glb)))
    elif args.command == "guide":
        from . import guide

        print(json.dumps(guide.run(args.dir, args.proxy)))
    elif args.command == "profiles":
        print(json.dumps({name: profiles.load(name) for name in profiles.names()}, indent=2))
    elif args.command == "setup":
        from . import setup as installer

        print(json.dumps(installer.run(args.models), indent=2))
    elif args.command == "ui":
        from . import ui as interface

        interface.launch(args.work, args.port)


def emit(folder: Path, state: dict, ran: list[str]) -> None:
    print(json.dumps({"dir": str(Path(folder).resolve()), **state}, indent=2))
    failed = [s for s in ran if state["stages"][s]["status"] == "failed"]
    if failed:
        sys.exit(
            f"stage {failed[0]} failed: {state['stages'][failed[0]]['metrics'].get('error')}; see {Path(folder) / failed[0]}.log"
        )


if __name__ == "__main__":
    main()
