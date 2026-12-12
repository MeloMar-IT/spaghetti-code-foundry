# Go layer (#1459): the Go toolchain on the base run image. cgo is off: the image has no C compiler.
ARG BASE_IMAGE=scf-run:base
ARG GO_VERSION

FROM golang:${GO_VERSION}-bookworm AS go

FROM ${BASE_IMAGE}
COPY --from=go /usr/local/go /usr/local/go
ENV PATH=/usr/local/go/bin:$PATH GOTOOLCHAIN=local CGO_ENABLED=0
USER node
