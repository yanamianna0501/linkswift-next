FROM --platform=$BUILDPLATFORM golang:1.24.13 AS build
ARG TARGETOS
ARG TARGETARCH
ENV GOTOOLCHAIN=local GOPROXY=off CGO_ENABLED=0 \
    GOCACHE=/src/.cache/go-build GOPATH=/src/.cache/gopath GOMODCACHE=/src/.cache/gomod
WORKDIR /src/engine
COPY engine/go.mod ./
COPY engine/cmd ./cmd
COPY engine/internal ./internal
RUN --network=none set -eu && \
    export GOOS="$TARGETOS" GOARCH="$TARGETARCH" && \
    artifact=linkswift-host && \
    if [ "$GOOS" = windows ]; then artifact=linkswift-host.exe; fi && \
    go build -trimpath -o "/out/$artifact" ./cmd/linkswift-host

FROM scratch AS artifact
COPY --from=build /out/ /
