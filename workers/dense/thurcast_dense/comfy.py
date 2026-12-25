import json
import signal
import socket
import subprocess
import sys
import time
import urllib.error
import urllib.request
import uuid
from collections.abc import Callable, Generator, Iterator
from contextlib import contextmanager
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

import websocket

from .activity import Activity
from .graph import COARSE_FILE, PICTURE_FILE, Workflow
from .pins import COMFYUI_COMMIT, COMFYUI_SOURCE

HOST = "127.0.0.1"
WORKER_FOLDER = Path(__file__).resolve().parents[1]
START_SECONDS = 300
REQUEST_SECONDS = 60
SILENCE_SECONDS = 5
EXIT_SECONDS = 5
KILL_SHOWS_SECONDS = 1
LOG_TAIL_CHARACTERS = 400
OUT_OF_MEMORY = ("OutOfMemory", "ran out of memory", "out of memory")
SAMPLER_NODE = "KSampler"
LISTENER_IS_REGISTERED = "status"

ports_given: set[int] = set()

type Command = Callable[["Folders", int], list[str]]


class ComfyFailed(Exception):
    pass


class OutOfMemory(ComfyFailed):
    pass


class TookTooLong(ComfyFailed):
    pass


class OutOfGpuMemory(OutOfMemory):
    pass


class OutOfTime(Exception):
    pass


@dataclass(frozen=True)
class Folders:
    root: Path

    @property
    def input(self) -> Path:
        return self.root / "input"

    @property
    def output(self) -> Path:
        return self.root / "output"

    @property
    def models(self) -> Path:
        return self.root / "models"

    @property
    def log(self) -> Path:
        return self.root / "comfyui.log"

    def prepare(self) -> None:
        for folder in (self.input / "3d", self.output, self.models, self.root / "page", self.root / "user"):
            folder.mkdir(parents=True, exist_ok=True)
        (self.root / "page" / "index.html").write_text("<!doctype html>")

    @property
    def picture(self) -> Path:
        return self.input / PICTURE_FILE

    @property
    def coarse(self) -> Path:
        return self.input / COARSE_FILE


@dataclass
class Ran:
    files: dict[str, Path] = field(default_factory=dict)
    seconds: dict[str, float] = field(default_factory=dict)
    sampling_seconds: dict[str, list[float]] = field(default_factory=dict)


def fetch_source(folder: Path) -> Path:
    if not (folder / "main.py").is_file():
        folder.mkdir(parents=True, exist_ok=True)
        for arguments in (
            ["init", "-q"],
            ["fetch", "-q", "--depth", "1", COMFYUI_SOURCE, COMFYUI_COMMIT],
            ["checkout", "-q", "FETCH_HEAD"],
        ):
            done = subprocess.run(["git", "-C", str(folder), *arguments], check=False, capture_output=True, text=True)
            if done.returncode != 0:
                raise ComfyFailed(f"ComfyUI cannot be fetched: {done.stderr.strip()[-LOG_TAIL_CHARACTERS:]}")
    return folder


def comfyui(source: Path, *more: str) -> Command:
    def command(folders: Folders, port: int) -> list[str]:
        return [
            sys.executable,
            str(source / "main.py"),
            "--listen",
            HOST,
            "--port",
            str(port),
            "--disable-auto-launch",
            "--disable-all-custom-nodes",
            "--disable-metadata",
            "--offline",
            "--front-end-root",
            str(folders.root / "page"),
            "--models-directory",
            str(folders.models),
            "--input-directory",
            str(folders.input),
            "--output-directory",
            str(folders.output),
            "--temp-directory",
            str(folders.root),
            "--user-directory",
            str(folders.root / "user"),
            *more,
        ]

    return command


class Comfy:
    def __init__(self, process: subprocess.Popen[bytes], port: int, folders: Folders) -> None:
        self._process = process
        self._address = f"{HOST}:{port}"
        self._folders = folders

    def ask(self, path: str, body: object = None) -> Any:
        request = urllib.request.Request(
            f"http://{self._address}/api{path}",
            None if body is None else json.dumps(body).encode(),
            {"content-type": "application/json"},
        )
        try:
            with urllib.request.urlopen(request, timeout=REQUEST_SECONDS) as answer:
                return json.load(answer)
        except urllib.error.HTTPError as refused:
            raise ComfyFailed(f"ComfyUI refused {path}: {refused.read().decode()[:LOG_TAIL_CHARACTERS]}") from refused
        except (OSError, ValueError) as error:
            raise ComfyFailed(f"ComfyUI did not answer {path}: {error}{self._how_it_ended()}") from error

    def wait_until_it_answers(self) -> None:
        give_up_at = time.monotonic() + START_SECONDS
        while True:
            try:
                self.ask("/system_stats")
                return
            except ComfyFailed:
                if self._process.poll() is not None:
                    raise ComfyFailed(f"ComfyUI did not start{self._how_it_ended()}") from None
                if time.monotonic() > give_up_at:
                    raise ComfyFailed(f"ComfyUI did not answer within {START_SECONDS} s") from None
                time.sleep(0.1)

    def run(self, flow: Workflow, activity: Activity, limit_seconds: float) -> Ran:
        give_up_at = time.monotonic() + limit_seconds
        client = uuid.uuid4().hex
        try:
            events = websocket.create_connection(f"ws://{self._address}/ws?clientId={client}", timeout=SILENCE_SECONDS)
        except (OSError, websocket.WebSocketException) as error:
            raise ComfyFailed(f"ComfyUI took no listener: {error}{self._how_it_ended()}") from error
        try:
            told = self._events(events, give_up_at)
            next(kind for kind, _ in told if kind == LISTENER_IS_REGISTERED)
            prompt = self.ask("/prompt", {"prompt": flow.graph, "client_id": client})["prompt_id"]
            return self._follow(told, prompt, flow, activity)
        except OutOfTime:
            step = activity.told()["step"]
            raise TookTooLong(
                f"given up after {limit_seconds:.0f} s in the step {step}: the piece did not end within its limit of "
                f"{limit_seconds:.0f} s"
            ) from None
        finally:
            events.close()

    def _events(self, events: Any, give_up_at: float) -> Iterator[tuple[str, dict[str, Any]]]:
        while True:
            left = give_up_at - time.monotonic()
            if left <= 0:
                raise OutOfTime
            events.settimeout(min(left, SILENCE_SECONDS))
            try:
                message = events.recv()
            except websocket.WebSocketTimeoutException:
                if self._process.poll() is not None:
                    raise self._lost() from None
                continue
            except (OSError, websocket.WebSocketException) as error:
                raise self._lost() from error
            if isinstance(message, str) and message:
                document = json.loads(message)
                yield document["type"], document.get("data", {})
            elif not message:
                raise self._lost()

    def _follow(
        self, told: Iterator[tuple[str, dict[str, Any]]], prompt: str, flow: Workflow, activity: Activity
    ) -> Ran:
        ran = Ran()
        running: str | None = None
        since = stepped = time.monotonic()
        for kind, data in told:
            if data.get("prompt_id") != prompt:
                continue
            now = time.monotonic()
            if kind == "executing" and running is not None:
                ran.seconds[running] = round(ran.seconds.get(running, 0.0) + now - since, 3)
            if kind == "executing":
                running, since, stepped = data.get("node"), now, now
                activity.show(running or "")
            if kind == "progress":
                activity.show(data.get("node") or running or "", int(data["value"]), int(data["max"]))
            if kind == "progress" and flow.graph.get(data.get("node", ""), {}).get("class_type") == SAMPLER_NODE:
                ran.sampling_seconds.setdefault(data["node"], []).append(round(now - stepped, 3))
                stepped = now
            elif kind == "executed" and data["node"] in flow.saved:
                ran.files[flow.saved[data["node"]]] = self._saved_file(data["node"], data["output"])
            elif kind == "execution_error":
                raise self._failure(data)
            elif kind == "execution_success":
                missing = sorted(set(flow.saved.values()) - set(ran.files))
                if missing:
                    raise ComfyFailed(f"ComfyUI saved no {', '.join(missing)}")
                return ran
        raise ComfyFailed("ComfyUI stopped answering")

    def _saved_file(self, step: str, output: dict[str, Any]) -> Path:
        files = output["3d"] if "3d" in output else output["images"]
        if not files:
            raise ComfyFailed(f"the step {step} saved nothing: its mesh is empty")
        [saved] = files
        return self._folders.output / str(saved["subfolder"]) / str(saved["filename"])

    @staticmethod
    def _failure(data: dict[str, Any]) -> ComfyFailed:
        said = f"{data['exception_type']}: {data['exception_message'].strip()}"
        if any(sign in said for sign in OUT_OF_MEMORY):
            return OutOfGpuMemory(data["node_id"])
        return ComfyFailed(f"the step {data['node_id']} ({data['node_type']}) failed: {said}")

    def _lost(self) -> ComfyFailed:
        try:
            self._process.wait(EXIT_SECONDS)
        except subprocess.TimeoutExpired:
            return ComfyFailed("ComfyUI closed the connection during the job and still runs")
        return ComfyFailed(f"ComfyUI ended during the job{self._how_it_ended()}")

    def _how_it_ended(self) -> str:
        code = self._process.poll()
        if code is None:
            return ""
        how = f"signal {signal.Signals(-code).name}" if code < 0 else f"exit code {code}"
        log = self._folders.log.read_text(errors="replace").strip()[-LOG_TAIL_CHARACTERS:]
        return f" with {how}: {log}"


def free_port() -> int:
    with socket.socket() as probe:
        probe.bind((HOST, 0))
        port: int = probe.getsockname()[1]
        if port not in ports_given:
            ports_given.add(port)
            return port
    return free_port()


def was_killed(process: subprocess.Popen[bytes]) -> bool:
    try:
        return process.wait(KILL_SHOWS_SECONDS) == -signal.SIGKILL
    except subprocess.TimeoutExpired:
        return False


@contextmanager
def started(command: Command, folders: Folders) -> Generator[Comfy]:
    folders.prepare()
    port = free_port()
    with folders.log.open("wb") as log:
        process = subprocess.Popen(command(folders, port), stdout=log, stderr=subprocess.STDOUT, cwd=WORKER_FOLDER)
    try:
        comfy = Comfy(process, port, folders)
        comfy.wait_until_it_answers()
        yield comfy
    except ComfyFailed as failed:
        if not isinstance(failed, OutOfMemory) and was_killed(process):
            raise OutOfMemory(str(failed)) from failed
        raise
    finally:
        process.kill()
        process.wait()
