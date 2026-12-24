import json
from pathlib import Path
from typing import Any

from .graph import Graph

SNAPSHOT = Path(__file__).with_name("comfy_nodes.json")
DYNAMIC = "COMFY_DYNAMICCOMBO_V3"
NUMBERS: dict[str, type | tuple[type, ...]] = {"INT": int, "FLOAT": (int, float)}

type Interface = dict[str, Any]


def read_snapshot() -> Interface:
    document: Interface = json.loads(SNAPSHOT.read_text())
    return document


def options_of(kind: Any, settings: dict[str, Any]) -> list[Any] | None:
    if isinstance(kind, list):
        return kind
    return settings.get("options") if kind == "COMBO" else None


def inputs_of(node: Interface, given: dict[str, Any]) -> tuple[dict[str, Any], set[str]]:
    required = dict(node["input"].get("required", {}))
    known = {**required, **node["input"].get("optional", {})}
    for name, spec in list(known.items()):
        if spec[0] != DYNAMIC:
            continue
        chosen = next((option for option in spec[1]["options"] if option["key"] == given.get(name)), None)
        nested = {f"{name}.{key}": each for key, each in chosen["inputs"].get("required", {}).items()} if chosen else {}
        known.update(nested)
        required.update(nested)
    return known, set(required)


def value_problem(value: Any, spec: list[Any]) -> str | None:
    kind, settings = spec[0], spec[1] if len(spec) > 1 else {}
    if kind == DYNAMIC:
        keys = [option["key"] for option in settings["options"]]
        return None if value in keys else f"{value!r} is not one of {keys}"
    options = options_of(kind, settings)
    if options is not None:
        free = settings.get("file_upload") or settings.get("image_upload")
        return None if free or value in options else f"{value!r} is not one of {options}"
    if kind in NUMBERS:
        if isinstance(value, bool) or not isinstance(value, NUMBERS[kind]):
            return f"{value!r} is not {kind}"
        low, high = settings.get("min", value), settings.get("max", value)
        return None if low <= value <= high else f"{value} is not from {low} to {high}"
    return None


def link_problem(graph: Graph, nodes: Interface, link: list[Any], spec: list[Any]) -> str | None:
    source, output = link
    if source not in graph:
        return f"no node is named {source}"
    given = nodes[graph[source]["class_type"]]["output"]
    if output >= len(given):
        return f"{source} has no output {output}"
    wanted = spec[0]
    if isinstance(wanted, list) or given[output] not in str(wanted).split(","):
        return f"{source} gives {given[output]}, not {wanted}"
    return None


def problems_of(graph: Graph, nodes: Interface) -> list[str]:
    problems = [
        f"{name}: the pinned ComfyUI has no node {node['class_type']}"
        for name, node in graph.items()
        if node["class_type"] not in nodes
    ]
    if problems:
        return problems
    for name, node in graph.items():
        given = node["inputs"]
        known, required = inputs_of(nodes[node["class_type"]], given)
        problems += [f"{name}: {missing} is missing" for missing in sorted(required - set(given))]
        for key, value in given.items():
            if key not in known:
                problems.append(f"{name}: {node['class_type']} has no input {key}")
                continue
            problem = (
                link_problem(graph, nodes, value, known[key])
                if isinstance(value, list)
                else value_problem(value, known[key])
            )
            if problem:
                problems.append(f"{name}.{key}: {problem}")
    return problems
