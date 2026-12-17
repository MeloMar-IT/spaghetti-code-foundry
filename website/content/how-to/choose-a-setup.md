---
title: "How to choose where the Foundry runs: Mac, Linux or Docker"
description: "The three setups side by side, what each one supports, and the one installer script for all of them."
slug: choose-a-setup
order: 0
group: "Get started"
time: "PT10M"
---

This page is for you if you have not installed the Foundry yet, or you want to move it. The Foundry runs in three setups. All three use the same code and the same installer.

## The three setups

| | **Mac** | **Linux** | **Docker** |
|---|---|---|---|
| The server | a login agent (`launchd`) | a `systemd` service | one container, started with Compose, on a Mac or a Linux host |
| The runs | on the Mac | on the server | one new container for every run, removed afterwards |
| A user's run is held by | the macOS sandbox | `bubblewrap` | its own container |
| Secrets | macOS Keychain | an encrypted file in the data folder | Docker secrets and the encrypted file |
| Best for | one person on one Mac | a server that is always on | runs that must not see each other |

What no setup supports: builds that need Apple tools (Xcode, simulators) run on the Mac only, a team's run is not supported on Linux yet, and Windows is not supported. The table of what each part does in each setup is in the setup check: `scf doctor`.

## Install with one script

The script never uses `sudo`. It writes only into your home folder and the folder you choose. Read it first if you like, then look at what it would do:

```bash
curl -fsSL https://raw.githubusercontent.com/MeloMar-IT/spaghetti-code-foundry/main/install.sh -o install.sh
```

```bash
sh install.sh --dry-run
```

Then run it. It picks Mac on a Mac and Linux on Linux:

```bash
sh install.sh
```

For the server in Docker (built from the code, so it needs no published image), add `--mode docker`. To give every run its own container, add `--run-containers`:

```bash
sh install.sh --mode docker --run-containers
```

`--service` keeps the Foundry running after you log out and installs its helper timers (login agents on a Mac, systemd user units on Linux). `--port` and `--dir` change the port and the folder. `sh install.sh --help` lists every option.

## After the install

1. Open the web page, `http://localhost:4777` (or the port you chose), and make the first admin account.
2. Sign in the agents: run `claude` once, and `gh auth login`.
3. Follow [your first run](/how-to/first-run/).

## Move between setups

The export and import move your settings, accounts and history from one setup to another (see [Write the export bundle](/guide/#write-the-export-bundle)). After an import the redo list says what you set up again on the new machine, for example the stored credentials when their key stayed in the Keychain of the old Mac.

## Next steps

- [Install on your Mac](/how-to/install/)
- [Run it as a service](/how-to/run-as-service/)
- [Use Docker with the Foundry](/how-to/docker/)
