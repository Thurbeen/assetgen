import json
import struct
from pathlib import Path
from typing import Any

HEADER = struct.Struct("<4sII")
CHUNK_HEADER = struct.Struct("<I4s")
TRIANGLE_LIST = 4


def triangles_of(path: Path) -> int:
    with path.open("rb") as file:
        magic, _, _ = HEADER.unpack(file.read(HEADER.size))
        if magic != b"glTF":
            raise ValueError(f"{path.name} is not a GLB file")
        length, _ = CHUNK_HEADER.unpack(file.read(CHUNK_HEADER.size))
        document: dict[str, Any] = json.loads(file.read(length))
    corners = 0
    for mesh in document.get("meshes", []):
        for primitive in mesh["primitives"]:
            if primitive.get("mode", TRIANGLE_LIST) == TRIANGLE_LIST:
                accessor = primitive.get("indices", primitive["attributes"]["POSITION"])
                corners += document["accessors"][accessor]["count"]
    return corners // 3
