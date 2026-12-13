# The local run image (#1461): the published base run image plus Claude Code at the version pinned in images/local/versions.env.
# `scf images build` builds it on the owner's computer and tags it scf-run:<version>. It is never pushed: Claude Code is not redistributed.
# Both arguments come from the command; there is no default, so a build without them fails.
ARG BASE_IMAGE
FROM ${BASE_IMAGE}
ARG CLAUDE_CODE_VERSION
USER root
ENV DISABLE_AUTOUPDATER=1
RUN test -n "$CLAUDE_CODE_VERSION" && npm install -g --registry=https://registry.npmjs.org "@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}" && claude --version | grep -F "$CLAUDE_CODE_VERSION" && npm cache clean --force && rm -rf /tmp/* /root/.npm
USER node
