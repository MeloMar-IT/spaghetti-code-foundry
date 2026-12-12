# The base run image (#1459): Node.js, git, gh and Codex, and nothing else the agents and git do not need.
# It never holds Claude Code or any sign-in file. A new tool here needs a reason in the pull request (docs/DESIGN.md, Run images).
# Every version comes from images/run/versions.env as a build argument; there is no default, so a build without it fails.
ARG NODE_VERSION

# Fetch the GitHub CLI keyring. curl stays out of the final image.
FROM node:${NODE_VERSION}-bookworm-slim AS gh-key
RUN apt-get update && apt-get install -y --no-install-recommends curl ca-certificates \
    && curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg -o /githubcli.gpg

# Final stage
FROM node:${NODE_VERSION}-bookworm-slim
ARG GIT_VERSION
ARG GH_VERSION
ARG CODEX_VERSION
LABEL org.opencontainers.image.source="https://github.com/MeloMar-IT/spaghetti-code-foundry"
LABEL com.spaghetti-code-foundry.licenses="/usr/share/licenses/scf"
COPY --from=gh-key /githubcli.gpg /etc/apt/keyrings/githubcli-archive-keyring.gpg
RUN test -n "$GIT_VERSION" && test -n "$GH_VERSION" && test -n "$CODEX_VERSION" \
    && apt-get update && apt-get upgrade -y && apt-get install -y --no-install-recommends ca-certificates \
    && echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" > /etc/apt/sources.list.d/github-cli.list \
    && apt-get update && apt-get install -y --no-install-recommends "git=1:${GIT_VERSION}-*" "gh=${GH_VERSION}" \
    && rm -rf /var/lib/apt/lists/* /var/cache/apt/archives/*.deb \
    && npm install -g "@openai/codex@${CODEX_VERSION}" \
    && npm cache clean --force \
    && rm -rf /tmp/* /root/.npm
RUN --mount=type=bind,source=notices.sh,target=/tmp/scf-notices.sh sh /tmp/scf-notices.sh base
USER node
