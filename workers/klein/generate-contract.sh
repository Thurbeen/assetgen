#!/bin/sh
set -eu
cd "$(dirname "$0")"
for schema in job job-result klein-params; do
  uv run --locked datamodel-codegen \
    --input "../../core/schemas/$schema.schema.json" \
    --input-file-type jsonschema \
    --output-model-type typing.TypedDict \
    --no-use-closed-typed-dict \
    --target-python-version 3.13 \
    --enum-field-as-literal all \
    --use-standard-collections \
    --disable-timestamp \
    --formatters ruff-format \
    --output "assetsmith_klein/contract/$(echo "$schema" | tr - _).py"
done
