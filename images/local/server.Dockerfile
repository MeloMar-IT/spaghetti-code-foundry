# The Compose server image with Claude Code (#1461): built on the owner's computer on top of the published server image, never pushed.
# The Claude Code version is the pin that the published image carries (/app/images/local/versions.env).
ARG SCF_IMAGE_TAG
FROM ghcr.io/melomar-it/spaghetti-code-foundry:${SCF_IMAGE_TAG}
USER root
ENV DISABLE_AUTOUPDATER=1
RUN test -f /app/images/local/versions.env || { echo "this server image has no pinned Claude Code version; use a newer SCF_IMAGE_TAG" >&2; exit 1; }
RUN CLAUDE_CODE_VERSION=$(sed -n 's/^CLAUDE_CODE_VERSION=//p' /app/images/local/versions.env) && test -n "$CLAUDE_CODE_VERSION" && npm install -g --registry=https://registry.npmjs.org "@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}" && claude --version | grep -F "$CLAUDE_CODE_VERSION" && npm cache clean --force && rm -rf /tmp/* /root/.npm
USER node
