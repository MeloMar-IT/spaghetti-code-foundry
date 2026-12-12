# Browser layer (#1459): Playwright's headless Chromium, pinned to one Playwright version, on the base run image.
ARG BASE_IMAGE=scf-run:base

FROM ${BASE_IMAGE}
LABEL com.spaghetti-code-foundry.licenses="/usr/share/licenses/scf"
ARG PLAYWRIGHT_VERSION
USER root
ENV PLAYWRIGHT_BROWSERS_PATH=/opt/ms-playwright
RUN test -n "$PLAYWRIGHT_VERSION" \
    && npm install -g "playwright@${PLAYWRIGHT_VERSION}" \
    && playwright install --with-deps --only-shell chromium \
    && rm -rf /var/lib/apt/lists/* /tmp/* /root/.npm \
    && npm cache clean --force
RUN --mount=type=bind,source=notices.sh,target=/tmp/scf-notices.sh sh /tmp/scf-notices.sh browser
USER node
