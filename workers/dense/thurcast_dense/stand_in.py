import argparse
import base64
import hashlib
import json
import os
import signal
import struct
import sys
import threading
import time
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any, cast

from PIL import Image

from .comfy import HOST, LISTENER_IS_REGISTERED, SAMPLER_NODE, Command, Folders
from .graph import Graph
from .interface import problems_of, read_snapshot

WEBSOCKET_KEY_SUFFIX = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
TEXT_FRAME = 0x81
SHORT_FRAME, LONG_FRAME = 126, 127
MESH_NODE, IMAGE_NODE = "SaveGLB", "SaveImage"
IMAGE_SIDE = 64
TRIANGLE_BYTES = 12
SMALL_FULL_MESH_TRIANGLES = 1000
STALL_SECONDS = 3600
SLOW_STEP_SECONDS = 0.2


def stand_in(options: list[str]) -> Command:
    def command(folders: Folders, port: int) -> list[str]:
        return [sys.executable, "-m", "thurcast_dense.stand_in", str(folders.root), str(port), *options]

    return command


def glb(triangles: int) -> bytes:
    corners = struct.pack("<9f", 0, 0, 0, 1, 0, 0, 0, 1, 0)
    indices = struct.pack("<3I", 0, 1, 2) * triangles
    document = {
        "asset": {"version": "2.0", "generator": "thurcast stand-in"},
        "scene": 0,
        "scenes": [{"nodes": [0]}],
        "nodes": [{"mesh": 0}],
        "meshes": [{"primitives": [{"attributes": {"POSITION": 0}, "indices": 1}]}],
        "buffers": [{"byteLength": len(corners) + len(indices)}],
        "bufferViews": [
            {"buffer": 0, "byteOffset": 0, "byteLength": len(corners)},
            {"buffer": 0, "byteOffset": len(corners), "byteLength": len(indices)},
        ],
        "accessors": [
            {
                "bufferView": 0,
                "componentType": 5126,
                "count": 3,
                "type": "VEC3",
                "min": [0, 0, 0],
                "max": [1, 1, 0],
            },
            {"bufferView": 1, "componentType": 5125, "count": 3 * triangles, "type": "SCALAR"},
        ],
    }
    text = json.dumps(document).encode()
    text += b" " * (-len(text) % 4)
    body = struct.pack("<I4s", len(text), b"JSON") + text
    body += struct.pack("<I4s", len(corners) + len(indices), b"BIN\0") + corners + indices
    return struct.pack("<4sII", b"glTF", 2, 12 + len(body)) + body


class StandIn:
    def __init__(self, root: Path, fault: str, mesh_mib: int, listens_after: float) -> None:
        self._listens_after = listens_after
        self._folders = Folders(root)
        self._faulty, _, fault = fault.partition("=")
        self._fault, _, self._only = fault.partition(":")
        self._full_triangles = (mesh_mib << 20) // TRIANGLE_BYTES or SMALL_FULL_MESH_TRIANGLES
        self._interface = read_snapshot()
        self._listener: Any = None
        self._prompt = ""

    def problems(self, graph: Graph) -> list[str]:
        return problems_of(graph, self._interface)

    def listen(self, listener: Any) -> None:
        time.sleep(self._listens_after)
        self._listener = listener
        self.tell(LISTENER_IS_REGISTERED)

    def tell(self, kind: str, **data: Any) -> None:
        payload = json.dumps({"type": kind, "data": {"prompt_id": self._prompt, **data}}).encode()
        size = len(payload)
        head = (
            struct.pack("!BB", TEXT_FRAME, size)
            if size < SHORT_FRAME
            else struct.pack("!BBH", TEXT_FRAME, SHORT_FRAME, size)
        )
        self._listener.write(head + payload)
        self._listener.flush()

    def run(self, prompt: str, graph: Graph) -> None:
        self._prompt = prompt
        print("got prompt", flush=True)
        self.tell("execution_start")
        for name, node in graph.items():
            self.tell("executing", node=name)
            if name == self._faulty and self._break(name, node["class_type"]):
                return
            if node["class_type"] == SAMPLER_NODE:
                for step in range(1, node["inputs"]["steps"] + 1):
                    if (name, self._fault) == (self._faulty, "slow"):
                        time.sleep(SLOW_STEP_SECONDS)
                    self.tell("progress", node=name, value=step, max=node["inputs"]["steps"])
            saved = self._saved(node, graph)
            if saved:
                self.tell("executed", node=name, output=saved)
        self.tell("executing", node=None)
        self.tell("execution_success")

    def _is_crowded(self) -> bool:
        jobs = self._folders.root.parent.parent
        return len(list(jobs.glob(f"*/{self._folders.root.name}/{self._folders.log.name}"))) > 1

    def _is_spared(self) -> bool:
        with Image.open(self._folders.picture) as picture:
            red, *_ = cast(tuple[int, ...], picture.convert("RGB").getpixel((0, 0)))
        return bool(self._only) and str(red >> 4) not in self._only

    def _break(self, name: str, class_type: str) -> bool:
        if self._is_spared():
            return False
        if self._fault.startswith("crowded-"):
            if not self._is_crowded():
                return False
            self._fault = self._fault.removeprefix("crowded-")
        if self._fault == "die":
            os.kill(os.getpid(), signal.SIGKILL)
        if self._fault == "stall":
            time.sleep(STALL_SECONDS)
        if self._fault != "oom":
            return False
        self.tell(
            "execution_error",
            node_id=name,
            node_type=class_type,
            exception_type="torch.OutOfMemoryError",
            exception_message="Allocation on device\nThis error means you ran out of memory on your GPU.",
        )
        return True

    def _saved(self, node: dict[str, Any], graph: Graph) -> dict[str, Any] | None:
        if node["class_type"] not in (MESH_NODE, IMAGE_NODE):
            return None
        prefix = node["inputs"]["filename_prefix"]
        if node["class_type"] == IMAGE_NODE:
            file = f"{prefix}_00001_.png"
            Image.new("RGB", (IMAGE_SIDE, IMAGE_SIDE), (128, 128, 255)).save(self._folders.output / file)
            return {"images": [{"filename": file, "subfolder": "", "type": "output"}]}
        file = f"{prefix}_00001_.glb"
        asked: int = graph["reduce"]["inputs"]["target_face_count"]
        triangles = self._full_triangles if prefix == "full_mesh" else min(asked, self._full_triangles)
        (self._folders.output / file).write_bytes(glb(triangles))
        return {"3d": [{"filename": file, "subfolder": "", "type": "output"}]}


def handler_of(model: StandIn) -> type[BaseHTTPRequestHandler]:
    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, format: str, *args: Any) -> None:
            pass

        def _answer(self, status: HTTPStatus, body: object) -> None:
            payload = json.dumps(body).encode()
            self.send_response(status)
            self.send_header("content-type", "application/json")
            self.send_header("content-length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)

        def do_GET(self) -> None:
            if self.path.startswith("/ws"):
                accepted = hashlib.sha1((self.headers["Sec-WebSocket-Key"] + WEBSOCKET_KEY_SUFFIX).encode()).digest()
                self.send_response(HTTPStatus.SWITCHING_PROTOCOLS)
                self.send_header("Upgrade", "websocket")
                self.send_header("Connection", "Upgrade")
                self.send_header("Sec-WebSocket-Accept", base64.b64encode(accepted).decode())
                self.end_headers()
                model.listen(self.wfile)
                self.rfile.read()
                return
            self._answer(HTTPStatus.OK, {})

        def do_POST(self) -> None:
            graph: Graph = json.loads(self.rfile.read(int(self.headers["content-length"])))["prompt"]
            problems = model.problems(graph)
            if problems:
                return self._answer(HTTPStatus.BAD_REQUEST, {"error": problems})
            self._answer(HTTPStatus.OK, {"prompt_id": "stand-in"})
            threading.Thread(target=model.run, args=("stand-in", graph), daemon=True).start()

    return Handler


def main(arguments: list[str]) -> None:
    parser = argparse.ArgumentParser(prog="stand_in", description="answers like ComfyUI, with no model and no GPU")
    parser.add_argument("root", type=Path)
    parser.add_argument("port", type=int)
    parser.add_argument("--fault", default="")
    parser.add_argument("--mesh-mib", type=int, default=0)
    parser.add_argument("--listens-after", type=float, default=0.0)
    options = parser.parse_args(arguments)
    model = StandIn(options.root, options.fault, options.mesh_mib, options.listens_after)
    ThreadingHTTPServer((HOST, options.port), handler_of(model)).serve_forever()


if __name__ == "__main__":
    main(sys.argv[1:])
