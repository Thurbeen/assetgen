#!/bin/sh
set -eu
if [ "$#" -ne 2 ]; then
    echo "usage: retopo.sh FOLDER SCALE  (retopologises FOLDER/dense.obj into FOLDER/quads.obj in the QuadWild-BiMDF container)" >&2
    exit 2
fi
engine="${THURCAST_CONTAINER:-${ASSETSMITH_CONTAINER:-podman}}"
image="${THURCAST_QUADWILD_IMAGE:-${ASSETSMITH_QUADWILD_IMAGE:-localhost/thurcast-quadwild:0.0.2}}"
case "$engine" in
    *podman) owner="--userns=keep-id" ;;
    *) owner="--user=$(id -u):$(id -g)" ;;
esac
exec "$engine" run --rm --init --pull=never --network=none "$owner" --volume="$(realpath "$1"):/work" "$image" /work "$2"
