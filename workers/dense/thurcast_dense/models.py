import hashlib
from pathlib import Path

from .pins import ModelFile


class WrongFile(Exception):
    pass


def sha256_of(path: Path) -> str:
    with path.open("rb") as file:
        return hashlib.file_digest(file, "sha256").hexdigest()


class ModelStore:
    def __init__(self, folder: Path) -> None:
        self._folder = folder
        self._verified: set[ModelFile] = set()

    def fetch(self, files: list[ModelFile]) -> None:
        from huggingface_hub import hf_hub_download

        for file in files:
            if file in self._verified:
                continue
            path = Path(
                hf_hub_download(
                    file.repository.name,
                    file.path,
                    revision=file.repository.revision,
                    local_dir=self._folder,
                    token=False,
                )
            )
            found = sha256_of(path)
            if found != file.sha256:
                path.unlink()
                raise WrongFile(f"{file.repository.name}/{file.path} is {found}, the worker pins {file.sha256}")
            self._verified.add(file)
