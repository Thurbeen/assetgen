import json
import re
import shutil
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from .jobs import sha256_of

FRONT = "front"
BARRED_BY_LICENCE = ("flux-3-image-klein",)
SYNTHETIC_ID = re.compile(r"[a-z0-9][a-z0-9._-]*")


@dataclass(frozen=True)
class TurnProfile:
    sides: dict[str, str]
    consistency: str
    front_phrases: tuple[str, ...]
    poses: dict[str, str]
    pose_of: dict[str, str]
    pose_breaks: dict[str, tuple[str, ...]]

    @classmethod
    def of(cls, document: dict[str, Any]) -> "TurnProfile":
        return cls(
            sides=dict(document["sides"]),
            consistency=document.get("consistency", ""),
            front_phrases=tuple(document.get("front_phrases", ())),
            poses=dict(document.get("poses", {})),
            pose_of=dict(document.get("pose_of", {})),
            pose_breaks={asset: tuple(views) for asset, views in document.get("pose_breaks", {}).items()},
        )

    def animated(self, kind: str) -> bool:
        return kind in self.poses

    def caption(self, side: str, asset: str, kind: str, prompt: str) -> str:
        for phrase in self.front_phrases:
            prompt = prompt.replace(phrase, "")
        pose = self.pose_of.get(asset, self.poses.get(kind, ""))
        return " ".join(part.strip() for part in (self.sides[side], self.consistency, prompt, pose) if part.strip())


@dataclass(frozen=True)
class SourceAsset:
    id: str
    kind: str
    round: str
    prompt: str
    views: tuple[str, ...]
    approved: bool
    barred: bool


def latest_entries(approvals: Path) -> dict[str, dict[str, Any]]:
    latest: dict[str, dict[str, Any]] = {}
    for entry in json.loads(approvals.read_text())["entries"]:
        latest[entry["asset"]] = entry
    return latest


def model_revisions(manifest: dict[str, Any]) -> list[str]:
    stages = [stage for drawn in manifest.get("rounds", {}).values() for stage in drawn["stages"].values()]
    return [stage.get("provenance", {}).get("model_revision") or "" for stage in stages]


def read_asset(store: Path, entry: dict[str, Any]) -> SourceAsset:
    folder = store / entry["asset"]
    manifest = folder / "manifest.json"
    recorded = json.loads(manifest.read_text()) if manifest.exists() else {}
    described = folder / "work" / entry["round"] / "asset.json"
    prompt = json.loads(described.read_text()).get("prompt", "") if described.exists() else ""
    return SourceAsset(
        id=entry["asset"],
        kind=recorded.get("kind", ""),
        round=entry["round"],
        prompt=prompt,
        views=tuple(entry.get("views", ())),
        approved=entry.get("decision") == "approved",
        barred=any(model in revision for revision in model_revisions(recorded) for model in BARRED_BY_LICENCE),
    )


def front_of(store: Path, asset: SourceAsset) -> Path:
    return store / asset.id / "concept" / asset.round / "concept.png"


def view_of(store: Path, asset: SourceAsset, side: str) -> Path:
    return store / asset.id / "views" / asset.round / f"concept_{side}.png"


def build(
    store: Path,
    approvals: Path,
    profile: TurnProfile,
    held_out: set[str],
    evaluate: list[str | dict[str, str]],
    out: Path,
    synthetic: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    entries = latest_entries(approvals)
    assets = {asset_id: read_asset(store, entry) for asset_id, entry in entries.items()}
    pairs: list[dict[str, Any]] = []
    pose_breaks: list[dict[str, Any]] = []
    for asset in sorted(assets.values(), key=lambda asset: asset.id):
        if asset.barred or not asset.approved or FRONT not in asset.views or not front_of(store, asset).exists():
            continue
        broken = profile.pose_breaks.get(asset.id, ()) if profile.animated(asset.kind) else ()
        if broken:
            pose_breaks.append({"asset": asset.id, "views": list(broken)})
        if FRONT in broken:
            continue
        sides = [
            side
            for side in profile.sides
            if side in asset.views and side not in broken and view_of(store, asset, side).exists()
        ]
        if not sides:
            continue
        source = f"pairs/{asset.id}/front.png"
        copy(front_of(store, asset), out / source)
        for side in sides:
            target = f"pairs/{asset.id}/{side}.png"
            copy(view_of(store, asset, side), out / target)
            pairs.append(
                {
                    "asset": asset.id,
                    "kind": asset.kind,
                    "side": side,
                    "caption": profile.caption(side, asset.id, asset.kind, asset.prompt),
                    "held_out": asset.id in held_out,
                    "synthetic": False,
                    "source": source,
                    "target": target,
                }
            )
    check_synthetic_ids(synthetic or [], set(assets) | held_out)
    pairs += synthetic_pairs(synthetic or [], profile, out)
    trained_assets = {pair["asset"] for pair in pairs if not pair["held_out"]}
    evaluation = []
    for named in evaluate:
        asset = assets[named] if isinstance(named, str) else read_asset(store, named)
        if asset.id in trained_assets:
            raise ValueError(f"{asset.id} is in evaluate and has trained pairs: an evaluated asset must be unseen")
        front = f"eval/{asset.id}/front.png"
        copy(front_of(store, asset), out / front)
        evaluation.append(
            {
                "asset": asset.id,
                "kind": asset.kind,
                "front": front,
                "captions": {side: profile.caption(side, asset.id, asset.kind, asset.prompt) for side in profile.sides},
            }
        )
    (out / "pairs.json").write_text(json.dumps(pairs, indent=1))
    (out / "evaluate.json").write_text(json.dumps(evaluation, indent=1))
    trained = [pair for pair in pairs if not pair["held_out"]]
    return {
        "pairs": len(pairs),
        "trained_pairs": len(trained),
        "held_out_pairs": len(pairs) - len(trained),
        "assets": len({pair["asset"] for pair in pairs}),
        "synthetic_pairs": sum(pair["synthetic"] for pair in pairs),
        "held_out": sorted(held_out),
        "evaluate": [item["asset"] for item in evaluation],
        "pose_breaks": pose_breaks,
        "barred_by_licence": sorted(asset.id for asset in assets.values() if asset.barred),
    }


def check_synthetic_ids(renders: list[dict[str, Any]], taken: set[str]) -> None:
    seen: set[str] = set()
    for render in renders:
        name = render["id"]
        if not SYNTHETIC_ID.fullmatch(name):
            raise ValueError(f"synthetic {name}: an id is lower-case letters, digits, dots, dashes and underscores")
        if name in taken:
            raise ValueError(
                f"synthetic {name}: the id names an asset of the store; a render must not stand in for one"
            )
        if name in seen:
            raise ValueError(f"synthetic {name}: the id is given twice")
        if FRONT not in render["files"]:
            raise ValueError(f"synthetic {name}: it has no front file")
        seen.add(name)


def synthetic_pairs(renders: list[dict[str, Any]], profile: TurnProfile, out: Path) -> list[dict[str, Any]]:
    pairs = []
    for render in renders:
        for name, entry in render["files"].items():
            if sha256_of(Path(entry["path"])) != entry["sha256"]:
                raise ValueError(f"synthetic {render['id']}/{name}: the file does not have the sha256 the batch names")
        source = f"synthetic/{render['id']}/front.png"
        copy(Path(render["files"][FRONT]["path"]), out / source)
        for side in profile.sides:
            if side not in render["files"]:
                continue
            target = f"synthetic/{render['id']}/{side}.png"
            copy(Path(render["files"][side]["path"]), out / target)
            pairs.append(
                {
                    "asset": render["id"],
                    "kind": render["kind"],
                    "side": side,
                    "caption": profile.caption(side, render["id"], render["kind"], render.get("prompt", "")),
                    "held_out": False,
                    "synthetic": True,
                    "source": source,
                    "target": target,
                }
            )
    return pairs


def copy(source: Path, target: Path) -> None:
    target.parent.mkdir(parents=True, exist_ok=True)
    shutil.copyfile(source, target)
