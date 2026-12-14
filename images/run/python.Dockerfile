# Python layer (#1459): Python 3 with venv and pip from Debian, on the base run image.
ARG BASE_IMAGE=scf-run:base

FROM ${BASE_IMAGE}
LABEL com.spaghetti-code-foundry.licenses="/usr/share/licenses/scf"
ARG PYTHON_VERSION
USER root
RUN test -n "$PYTHON_VERSION" \
    && apt-get update && apt-get install -y --no-install-recommends "python3=${PYTHON_VERSION}-*" python3-venv python3-pip \
    && rm -rf /var/lib/apt/lists/* /var/cache/apt/archives/*.deb
ENV PIP_NO_CACHE_DIR=1 PIP_DISABLE_PIP_VERSION_CHECK=1
RUN --mount=type=bind,source=notices.sh,target=/tmp/scf-notices.sh sh /tmp/scf-notices.sh python
USER node
