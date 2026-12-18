---
title: "How to install the Foundry on a Linux server"
description: "Install the Foundry on a clean Ubuntu LTS server as an unprivileged account, run it as a systemd service with timers, and put it behind an HTTPS proxy."
slug: install-linux-server
order: 7
group: "Get started"
time: "PT30M"
---

This page is for admins who want the Foundry to run on a Linux server, such as a clean Ubuntu 24.04 LTS. The Foundry runs as its own unprivileged account, never as root, as a systemd user service. At the end the server starts at boot, restarts after a crash, and answers on `127.0.0.1:4777`. A proxy with HTTPS in front of it lets other people in. Read the [known limits](/guide/#known-limits-before-you-rely-on-it) first.

## Before you start

- A server with Ubuntu 24.04 LTS (or another systemd distribution) and an account that can use `sudo`.
- A DNS name that points to the server, only if you want other people to reach it.
- Accounts for [Claude Code](https://docs.claude.com/en/docs/claude-code) and the [GitHub CLI](https://cli.github.com).

## Steps

### 1. Install the packages (as the admin)

```bash
sudo apt update
sudo apt install -y git curl ca-certificates bubblewrap libpam-systemd dbus-user-session
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt install -y nodejs
```

On Ubuntu 24.04, also let `bubblewrap` hold the runs of users who are not admins. This loads the profile Ubuntu ships for it:

```bash
sudo apt install -y apparmor-profiles
sudo cp /usr/share/apparmor/extra-profiles/bwrap-userns-restrict /etc/apparmor.d/
sudo apparmor_parser -r /etc/apparmor.d/bwrap-userns-restrict
```

### 2. Make the account (as the admin)

```bash
sudo adduser --disabled-password --gecos "" scf
sudo loginctl enable-linger scf
```

`enable-linger` lets the account's services start at boot and keep running when nobody is logged in.

### 3. Install the Foundry (as the new account)

```bash
sudo -iu scf
git clone https://github.com/MeloMar-IT/spaghetti-code-foundry.git
cd spaghetti-code-foundry
npm ci && npm run build
npm config set prefix ~/.local
npm link
echo 'export PATH="$HOME/.local/bin:$PATH"' >> ~/.profile && . ~/.profile
```

Install and sign in to `claude` and `gh` as the same account. `scf doctor` lists what is missing.

### 4. Create the admin and start the service

```bash
scf user create --admin
mkdir -p ~/code/my-project
scf service install --repo ~/code/my-project
scf service status
```

`scf service install` refuses to run as root. It writes `~/.config/systemd/user/scf-server.service`, starts it and says what to do when something is missing. The helpers (`scf analyst install`, `scf governor install` and the others) become systemd timers.

### 5. Let other people in with HTTPS (optional)

The server listens on this computer only. Put [Caddy](https://caddyserver.com/docs/install#debian-ubuntu-raspbian) in front of it. In `/etc/caddy/Caddyfile`:

```
scf.example.com {
    reverse_proxy 127.0.0.1:4777
}
```

Replace the text that is in the file, then reload Caddy and open only SSH, 80 and 443:

```bash
sudo systemctl reload caddy
sudo ufw allow OpenSSH
sudo ufw allow 80,443/tcp
sudo ufw enable
```

Now tell the Foundry the name. A server has no browser, so open a tunnel from your own computer (port 4777 on both ends):

```bash
ssh -L 4777:127.0.0.1:4777 you@scf.example.com
```

Open `http://localhost:4777`, add `scf.example.com` to **Allowed host names** and set **Public address** to `https://scf.example.com` in Settings, section Network. Other computers are refused when they do not come through the proxy over HTTPS.

## Check that it worked

- `scf service status` says `installed · running`.
- `curl -I http://127.0.0.1:4777/` on the server answers.
- `kill -9` the pid that `scf service status` shows: a few seconds later the service runs again.
- `systemctl --user list-timers` lists the helpers you installed.

## Next steps

- [Keep the Foundry running as a login service](/how-to/run-as-service/)
- [Let the Foundry build your GitHub issues](/how-to/github-issues/)
- [User guide: Install on a Linux server](/guide/#install-on-a-linux-server)
- [Fix common problems](/how-to/troubleshoot/)
