FROM docker.io/library/debian:trixie-20261123-slim@sha256:8aa5a7bf5a1955bddbe7d74fcdd0b91ab30e74362a8b73af672b0481b35b44a0

ARG DEBIAN_FRONTEND=noninteractive
RUN apt-get update && apt-get install -y --no-install-recommends \
    build-essential \
    ca-certificates \
    cmake \
    git \
    libboost-filesystem-dev \
    libboost-regex-dev \
    libboost-system-dev \
    libgmm++-dev \
    liblapack-dev \
    libopenblas64-serial-dev \
    ninja-build \
    && rm -rf /var/lib/apt/lists/*

ARG QUADWILD_TAG=v0.0.2
ARG QUADWILD_COMMIT=eef4fc390f071c4194196b0bea3b6fc243893adf
RUN git clone --depth 1 --branch "$QUADWILD_TAG" https://github.com/cgg-bern/quadwild-bimdf.git /src \
    && test "$(git -C /src rev-parse HEAD)" = "$QUADWILD_COMMIT" \
    && git -C /src -c submodule.libs/blossom5-cmake.update=none submodule update --init --recursive --depth 1

# Built with GCC 14, quad_from_patches spins forever at the end of main() without the return values upstream added after v0.0.2.
ARG RETURN_FROM_MAIN_FIX=a6b6b96d7c23ac138a206a738202ebc16fd01df7
RUN git -C /src fetch --depth 2 origin "$RETURN_FROM_MAIN_FIX" \
    && git -C /src diff "$RETURN_FROM_MAIN_FIX^" "$RETURN_FROM_MAIN_FIX" | git -C /src apply

RUN cmake -S /src -B /src/build -G Ninja \
    -D CMAKE_BUILD_TYPE=Release \
    -D QUADRETOPOLOGY_WITH_GUROBI=0 \
    -D SATSUMA_ENABLE_BLOSSOM5=0 \
    && ninja -C /src/build \
    && mkdir -p /opt/quadwild \
    && cp -r /src/config /opt/quadwild/config \
    && cp /src/build/Build/bin/quadwild /src/build/Build/bin/quad_from_patches /usr/local/bin/

COPY quadwild-retopo.sh /usr/local/bin/quadwild-retopo
ENTRYPOINT ["/usr/local/bin/quadwild-retopo"]
