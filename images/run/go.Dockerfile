# Go layer (#1459): the Go toolchain on the base run image. cgo is off: the image has no C compiler.
ARG BASE_IMAGE=scf-run:base
ARG GO_VERSION

FROM golang:${GO_VERSION}-bookworm AS go

FROM ${BASE_IMAGE}
LABEL com.spaghetti-code-foundry.licenses="/usr/share/licenses/scf"
USER root
COPY --from=go /usr/local/go /usr/local/go
ENV PATH=/usr/local/go/bin:$PATH GOTOOLCHAIN=local CGO_ENABLED=0
RUN --mount=type=bind,source=notices.sh,target=/tmp/scf-notices.sh sh /tmp/scf-notices.sh go
USER node
