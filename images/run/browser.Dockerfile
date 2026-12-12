# Browser layer (#1459): Playwright's headless Chromium, pinned to one Playwright version, on the base run image.
ARG BASE_IMAGE=scf-run:base

FROM ${BASE_IMAGE}
ARG PLAYWRIGHT_VERSION
USER root
ENV PLAYWRIGHT_BROWSERS_PATH=/opt/ms-playwright
RUN test -n "$PLAYWRIGHT_VERSION" \
    && npm install -g "playwright@${PLAYWRIGHT_VERSION}" \
    && playwright install --with-deps --only-shell chromium \
    && rm -rf /var/lib/apt/lists/* /tmp/* /root/.npm \
    && npm cache clean --force
USER node
