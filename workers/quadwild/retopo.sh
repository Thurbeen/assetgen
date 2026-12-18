#!/bin/sh
set -eu
if [ "$#" -ne 2 ]; then
    echo "usage: retopo.sh FOLDER SCALE  (retopologises FOLDER/dense.obj into FOLDER/quads.obj in the QuadWild-BiMDF container)" >&2
    exit 2
fi
engine="${ASSETGEN_CONTAINER:-podman}"
image="${ASSETGEN_QUADWILD_IMAGE:-localhost/assetgen-quadwild:0.0.2}"
case "$engine" in
    *podman) owner="--userns=keep-id" ;;
    *) owner="--user=$(id -u):$(id -g)" ;;
esac
exec "$engine" run --rm --init --pull=never --network=none "$owner" --volume="$(realpath "$1"):/work" "$image" /work "$2"
