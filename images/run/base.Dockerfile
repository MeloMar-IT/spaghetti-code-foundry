# The base run image (#1459): Node.js, git, gh and Codex, and nothing else the agents and git do not need.
# procps (ps, for the test tools of the flows), openssh-client (git over SSH and the deploy keys), and jq (the Jira and Linear
# flows; their curl is not here: the base has no curl) are here because the Foundry's own flows call them in every run. The user id 501 (the first user on a Mac) has a name,
# because ssh and ssh-keygen stop with "No user exists" for an id with no entry.
# It never holds Claude Code or any sign-in file. A new tool here needs a reason in the pull request (docs/DESIGN.md, Run images).
# Every version comes from images/run/versions.env as a build argument; there is no default, so a build without it fails.
ARG NODE_VERSION

# Fetch the GitHub CLI package from its release page, where every version stays (its apt repository keeps only the newest),
# and check it against the pinned hash. curl stays out of the final image.
FROM node:${NODE_VERSION}-bookworm-slim AS gh-deb
ARG GH_VERSION
ARG GH_SHA256_AMD64
ARG GH_SHA256_ARM64
RUN apt-get update && apt-get install -y --no-install-recommends curl ca-certificates \
    && arch="$(dpkg --print-architecture)" \
    && case "$arch" in amd64) sum="$GH_SHA256_AMD64" ;; arm64) sum="$GH_SHA256_ARM64" ;; *) echo "no gh package for $arch" >&2; exit 1 ;; esac \
    && curl -fsSL "https://github.com/cli/cli/releases/download/v${GH_VERSION}/gh_${GH_VERSION}_linux_${arch}.deb" -o /gh.deb \
    && echo "$sum  /gh.deb" | sha256sum -c -

# Final stage
FROM node:${NODE_VERSION}-bookworm-slim
ARG GIT_VERSION
ARG GH_VERSION
ARG CODEX_VERSION
LABEL org.opencontainers.image.source="https://github.com/MeloMar-IT/spaghetti-code-foundry"
LABEL com.spaghetti-code-foundry.licenses="/usr/share/licenses/scf"
# node_modules of a checkout is a volume of the run container (#1573). Docker copies the mode of the folder in the image onto a
# new volume, so the run user (not root, any id) can write to it.
LABEL com.spaghetti-code-foundry.deps-volume="1"
RUN mkdir -p /work/node_modules /work/repo/node_modules && chmod 0777 /work/node_modules /work/repo/node_modules
RUN --mount=type=bind,from=gh-deb,source=/gh.deb,target=/scf-gh.deb \
    test -n "$GIT_VERSION" && test -n "$GH_VERSION" && test -n "$CODEX_VERSION" \
    && apt-get update && apt-get upgrade -y && apt-get install -y --no-install-recommends ca-certificates procps openssh-client jq \
    && apt-get install -y --no-install-recommends "git=1:${GIT_VERSION}-*" /scf-gh.deb \
    && test "$(dpkg-query -W -f '${Version}' gh)" = "$GH_VERSION" \
    && rm -rf /var/lib/apt/lists/* /var/cache/apt/archives/*.deb \
    && echo "scf:x:501:20::/home/scf:/bin/sh" >> /etc/passwd \
    && npm install -g "@openai/codex@${CODEX_VERSION}" \
    && npm cache clean --force \
    && rm -rf /tmp/* /root/.npm
RUN --mount=type=bind,source=notices.sh,target=/tmp/scf-notices.sh sh /tmp/scf-notices.sh base
USER node
