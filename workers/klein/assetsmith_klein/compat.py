import os
import sys

warned_variables: set[str] = set()


def env_var(suffix: str, default: str | None = None) -> str | None:
    current = f"ASSETSMITH_{suffix}"
    legacy = f"ASSETGEN_{suffix}"
    if os.environ.get(current):
        return os.environ[current]
    if not os.environ.get(legacy):
        return default
    if legacy not in warned_variables:
        warned_variables.add(legacy)
        print(f"assetsmith: {legacy} is deprecated, use {current}", file=sys.stderr)
    return os.environ[legacy]
