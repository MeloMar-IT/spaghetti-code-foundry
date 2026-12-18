---
title: "How to use Docker with the Foundry"
description: "Run each change in one Docker container shared by its steps, or run the Foundry server in Docker. Switch on, images, network, errors."
slug: docker
order: 9
group: "Configure and extend"
time: "PT30M"
---

This page is for admins. Docker can be used in two ways: **run containers** (each run gets its own container, shared by all its steps, started by a service on the host) and **the server in Docker** (the Foundry itself runs in a container, started with Compose). In Compose, `scf containers` refuses to start: "The container service needs a server that runs on the host. It is not available when the Foundry runs in its own container (Compose). Run it on the host with `scf containers --tcp host:port` and set SCF_CONTAINERS_URL for the Foundry in the container." To use both together, see "Run containers for a server in a container (TCP)" in the user guide. When you are done, you know which one you need and how to set it up. Read the [known limits](/guide/#known-limits-before-you-rely-on-it) first. `sh install.sh --mode docker` sets up the server for you (see [choose where the Foundry runs](/how-to/choose-a-setup/)).

## Two ways to use Docker

| | Run containers | The server in Docker |
|---|---|---|
| What runs in Docker | Each run, in one container shared by its steps | The Foundry server |
| How you switch it on | `containers.runs` and `scf containers` | `docker compose up -d` |
| Default | Off | Not used |
| More | [Run every step in a run container](/guide/#run-every-step-in-a-run-container) | [Run the server in Docker](/guide/#16-run-the-server-in-docker) |

Each run gets its own container, shared by all its steps. The container is removed when the run ends or waits.

## Before you start

For run containers:

- The Foundry is installed on this computer, with the `scf` command and an admin account. See [Install the Foundry](/how-to/install/).
- Docker Engine or Docker Desktop. `docker version` must show both a Client and a Server part.
- This computer is not Windows, and the Foundry does not run as root.
- Private repositories: a run container gets a GitHub token only for a repository that signs in with the GitHub App. A private repository that uses the machine's own `gh` login, a personal token or a deploy key gets none, and its runs stop before the first step. Connect such a repository with the GitHub App first (on its page), or leave run containers off for it. Public repositories run without a token.
- Disk space: the images stay on the computer. Check what Docker uses with `docker system df`.
- Memory: a run container may use up to `containers.memory_mb` (default 2048 MB). The queue starts no more runs at once than the memory of this computer divided by `containers.memory_mb`, and the processors divided by `containers.cpus`. While a step runs the tests, the container may use `containers.test_cpus` processors instead; only `containers.cpus` counts for the queue. With Docker Desktop, give its virtual machine at least that much memory.
- Shell steps at once: every shell step of a run container (clone, install, build, tests) takes one of `containers.heavy_steps` places (default `2`, `0` means no limit), shared by all runs on this computer. Steps that find every place taken wait, and their log says so; the wait does not count against their time limit. This keeps many runs started together from overloading Docker Desktop's file sharing.

For the server in Docker:

- Docker with Compose: `docker compose version` must print a version.

## Steps

These steps switch on run containers. The server in Docker is the last part of this page.

### 1. Check that Docker works

```sh
docker version
docker info
```

Both must answer without an error. If not, start Docker first.

### 2. Start the container service

```sh
scf containers
```

It is the only part that talks to Docker. Leave it running in its own terminal. It prints "The container service is listening on …". To have it start by itself after a restart, run `scf containers install` instead.

### 3. Build the local run image

```sh
scf images build --from-source
```

It builds the base run image from this code and adds Claude Code at the version pinned for this release. (Without `--from-source` it pulls the published base image; none is published yet.) It is tagged `scf-run:<version>` and stays on this computer. At the end it says "Built … It stays on this computer and is never pushed." Build it again after each update of the Foundry.

The Codex CLI in the image comes from the base image, which is published only on a release tag. A base image you built on this computer keeps its old Codex until you rebuild it; then run `scf images build` again.

### 4. Switch on run containers

Open **Administration** → **Settings** → **Run containers**, and set **Run every step in a container** to on. Or set it in `config.yaml`:

```yaml
containers:
  runs: on
```

All the settings of this section:

| Setting | In Settings | Default |
|---|---|---|
| `containers.runs` | **Run every step in a container** | `off` |
| `containers.image` | **Run container image** | `node:22-slim` |
| `containers.allowed_images` | **Allowed repository run images** | none |
| `containers.memory_mb` | **Memory limit (MB)** | `2048` |
| `containers.cpus` | **Processor limit** | `2` |
| `containers.test_cpus` | **Processor limit while testing** | `4` |
| `containers.heavy_steps` | **Heavy steps at once** | `2` |
| `containers.max_minutes` | **Time limit (minutes)** | `120` |

Only flows with `workspace: empty` run in a container. All built-in flows that work on a repository do. A team's run does not.

### 5. Start a change and watch it

Start a change as usual. The run page shows "run container started in N ms" and the image it uses. The run log says "the run image has …" when the tools check passes.

### 6. Switch run containers off

Set **Run every step in a container** to off. Runs that start or resume afterwards run on the host as before. Keep `scf containers` running until the container runs have ended or are waiting.

## The run images

- **Where they come from.** `scf images build` takes the published base run image, `ghcr.io/melomar-it/spaghetti-code-foundry-run-base`, and adds Claude Code. The result is `scf-run:<version>`. It is never pushed.
- **Which one a run uses.** Leave `containers.image` at `node:22-slim`: that means the local run image. Any other value is used as it is.
- **Updates.** Build it again after each update. A self-update builds the new image before it switches, and keeps the old version if the build fails.
- **Removal of old images.** `scf containers` removes old run images that no run needs. It keeps its own version, the two before it, every newer one, the version an update replaced, and every image a run still holds. Each install marks its images with a tag `scf-run-claim:<version>_<install>`. An image nobody marked is never removed: remove it yourself with `docker image rm`.
- **A run keeps its image** when it resumes, even if the setting or the local image changed.
- **A repository's own image.** Build it `FROM ghcr.io/melomar-it/spaghetti-code-foundry-run-base:<version>`, add your tools (and `claude` if a flow has Claude steps), and push it to your registry. On the repository's page, name it by its digest in the **Run image** section. Then an admin adds the exact reference to **Allowed repository run images** (`containers.allowed_images`). Without that entry it is not used. The published layers `-run-java`, `-run-python`, `-run-go` and `-run-browser` are other bases, used the same way.

## What a run can reach

- **Credentials.** The container gets the agent sign-ins of the flow's agents, and a read-only GitHub token for the run's repository (none with a personal token or a deploy key). They live in a memory file and are gone with the container. The Claude token is long-lived: rotate it if you think it leaked. A Codex step signs in with an API key only (`OPENAI_API_KEY` or `CODEX_API_KEY` for the server, or an AI account); a ChatGPT login (`codex login`) is never given to a container. A flow with a Codex step and no usable key stops before its first step. Its Codex folder is made clean inside the container.
- **Codex model.** A Codex step in a container with no model set gets `gpt-6.3-astra`, unless the default model of the OpenAI provider names another model. A model the Foundry knows OpenAI refuses (`gpt-5-codex`, `gpt-5`, or a Claude name) stops the run before its first step, and the message names the setting to change. See [Run every step in a run container](/guide/#run-every-step-in-a-run-container) in the guide.
- **Network.** A run cannot reach the Foundry server, anything else on this computer, or a local model. It reaches only GitHub, the package registries, the hosts of the flow's models and the workspace's `hosts` list. `docker logs <run container name>-proxy` lists each refused host. A run's objects are named `scf-<repository>-<story>-<ending>` (or `scf-<flow>-<ending>` without a story), and the proxy adds `-proxy`.
- **Package cache.** npm packages are shared after a check. Gradle, Maven and pip use a cache per run, so they download again.
- **Dependency folders stay in the container (#1573).** The `node_modules` folder of the workspace root and of `repo/` is a Docker volume of the run container, so `npm ci` does not write thousands of files to the shared folder. It is removed with the container. Only a git checkout with a `package.json` and a lockfile gets one, and only when its `node_modules` is empty or missing; a link, a tracked folder, or one that already has files stays on the shared folder, and the run log says why. The dependencies are installed again in a new container before the next step. The sources, test reports and the run's `files` folder stay on the shared folder, and git does not show `node_modules`. The GitHub container gets none. Run `scf images build` after an update, because older run images have no volume label. Not yet checked on a real Docker Engine.
- **Docker for tests.** Off by default. An admin can allow it per repository, on the repository's page. It also needs an image that has rootless Docker (the default local image does not) and it loosens the sandbox of the run container: no seccomp or AppArmor profile, and the rights to map users. See [Run every step in a run container](/guide/#run-every-step-in-a-run-container).

## When something is wrong

| What you see | What to do |
|---|---|
| `The container service did not start: Cannot list the containers: …` | Docker is stopped. Start Docker, then run `scf containers` again. |
| `` …; start `scf containers` on this computer (and restart it after an upgrade) `` | The service is not running. Start it, or restart it after an upgrade. |
| `` the run image is not on this computer: …; build it with `scf images build` `` | Run `scf images build`. |
| `` the container service runs another version (…) than the server (…); restart `scf containers` `` | Restart `scf containers`. |
| `` the run image has no …; build the local run image with `scf images build`, or set containers.image to an image that has it `` | A tool is missing in the image. Build the local image, or use an image that has the tool. |
| `the run container ran out of memory` | Raise **Memory limit (MB)**, and the memory of Docker Desktop. |
| `the run container stopped` | The container was stopped or removed while the step ran. Resume the change. |
| `the repository is private and a run container gets no GitHub token for it (…); connect the repository with the GitHub App on its page, or switch run containers off (Settings, Run containers)` | Connect the repository with the GitHub App on its page, or switch run containers off. |
| `a flow with workspace "…" cannot run in a run container yet (only "empty" can); turn containers.runs off to run it` | Use a flow with `workspace: empty`, or switch run containers off. |
| `this step has its own Docker image, which a run container cannot use; remove sandbox.docker_image for the step or turn containers.runs off` | Remove `sandbox.docker_image` from the step. |
| `the run image of this repository is not allowed by an administrator: …; an administrator can add it to containers.allowed_images (Settings, Run containers)` | An admin adds the reference to **Allowed repository run images**. |
| `` the run image of this repository is not built on the base run image: … has no valid com.spaghetti-code-foundry.base-version label; build it FROM ghcr.io/melomar-it/spaghetti-code-foundry-run-base:<version> `` | Build the repository's image `FROM` the base run image. |
| `a Codex step would use the model gpt-5-codex, which OpenAI does not offer to a Codex step: set a current model …` | Set a current model (the default is `gpt-6.3-astra`) with `model:` on the step, `roles.reviewer` or `roles.coder`, a routing rule, or the default model of the OpenAI provider. The run stops before its first step. |
| `the Codex model … is not available to this OpenAI account …: set a model the account can use …` | The OpenAI account has no access to the model. Set another model, as above. |
| A step fails on a host | Add the host to the workspace's `hosts` list. |
| `The container service must not run as root.` | Start `scf containers` as your own user. |

## Run the server in Docker

This has been tried on Docker Desktop for Mac only, so check the first start on a Linux host yourself. The easy way is `sh install.sh --mode docker`, which builds the images from the code. The steps below need a published release image, and none is published yet.

1. Get the files of the release: `git clone --branch v<version> https://github.com/MeloMar-IT/spaghetti-code-foundry.git`. Work in that folder. `compose.yaml` builds the image from `images/local/server.Dockerfile`, so `compose.yaml` alone is not enough.
2. Make the credential key and keep a copy somewhere safe: `openssl rand -hex 32 > scf-credential-key`. Compose reads it as the Docker secret `scf-credential-key`.
3. Set the version: `echo "SCF_IMAGE_TAG=<version>" > .env`. Use the version of the release, without the `v`.
4. Start it: `docker compose up -d`. The first start builds the image on this computer: the published image plus Claude Code.
5. Wait until `docker compose ps` shows `healthy`, then open `http://localhost:4777`.
6. Make the first admin on the setup page in the browser (`SCF_TRUST_GATEWAY` is set in the Compose file). Or run `docker compose exec scf scf user create --admin`.
7. To reach it from another computer, keep the port on `127.0.0.1` (`"127.0.0.1:${SCF_PORT:-4777}:4777"`). Put an HTTPS proxy on the host in front, and add its host name to **Allowed host names** (`server.allowed_hosts`). Never bind the port to `0.0.0.0`. See [Access from other computers](/guide/#access-from-other-computers).

Run containers need one more file in this mode: add `compose.containers.yaml`, install the container service on the host with `scf containers install --tcp`, and set `SCF_DATA` in `.env` (see [Run containers with the Compose server](/guide/#run-containers-with-the-compose-server)). Without it, the steps run inside the server container. Build the run image on the host (`scf images build --from-source`). Inside the server container the same command says: "The run image is for runs on the host. In Compose, build the server image instead: docker compose build --pull". For upgrades, backups and going back, see [Run the server in Docker](/guide/#16-run-the-server-in-docker).

## Check that it worked

- Run containers: a new change shows "run container started in N ms" on its run page.
- The server in Docker: `docker compose ps` shows `healthy`, and `http://localhost:4777` opens.

## Next steps

- [Keep your code and secrets safe](/how-to/safety/)
- [Fix common problems](/how-to/troubleshoot/)
- [Run every step in a run container](/guide/#run-every-step-in-a-run-container)
- [Running in a container](/guide/#running-in-a-container)
- [The container settings](/guide/#settings-containers)
