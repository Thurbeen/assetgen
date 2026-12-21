import json
from pathlib import Path
from typing import Any

from jsonschema import Draft202012Validator
from referencing import Registry, Resource

SCHEMA_SUFFIX = ".schema.json"


class Contract:
    def __init__(self, schemas: Path) -> None:
        documents: dict[str, Any] = {
            path.name.removesuffix(SCHEMA_SUFFIX): json.loads(path.read_text())
            for path in sorted(schemas.glob(f"*{SCHEMA_SUFFIX}"))
        }
        resources = [(document["$id"], Resource.from_contents(document)) for document in documents.values()]
        registry: Registry[Any] = Registry().with_resources(resources)
        self._validators = {
            name: Draft202012Validator(document, registry=registry) for name, document in documents.items()
        }

    def problems(self, schema: str, document: object) -> list[str]:
        errors = sorted(self._validators[schema].iter_errors(document), key=lambda error: list(error.absolute_path))
        return [f"/{'/'.join(str(part) for part in error.absolute_path)} {error.message}" for error in errors]
