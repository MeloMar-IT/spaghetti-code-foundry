---
title: "How to scan and fix your code with SonarQube"
description: "Start a SonarQube server in Docker, store its token, switch scanning on per repository, and read and fix findings before the daily release."
slug: sonarqube
order: 10
group: "Configure and extend"
time: "PT45M"
---

This page is for admins. The Foundry can scan your repositories with a SonarQube Community server that you run yourself. When you are done, the daily release scans `develop`, fixes what it can, and shows the rest in the release pull request.

## Before you start

- An admin account in the Foundry.
- The daily release is set up. See [Run the daily release](/how-to/daily-release/).
- Docker with Compose, and about 4 GB of memory for Docker.
- On Linux: the system setting `vm.max_map_count=524288` (the search engine of the server needs it). A Mac with Docker Desktop normally needs nothing.

## Steps

### 1. Start a SonarQube server

Make a folder for the server, outside any repository. Put a `docker-compose.yml` in it with a `sonarqube:community` service and a Postgres service, and publish the port on this computer only (`127.0.0.1:9000:9000`). The full file is in [SonarQube setup](../../../docs/SONARQUBE_SETUP.md). Then start it and wait until it answers:

```bash
docker compose up -d
curl -s http://127.0.0.1:9000/api/system/status
```

The server is ready when the answer contains `"status":"UP"`. The first start takes a few minutes. Sign in as `admin`, and change the password when it asks.

### 2. Make a user and a token

1. In SonarQube, make a user named `scf-scanner`.
2. Give that user **Execute Analysis** and **Create Projects**, and nothing more.
3. Sign in as that user and make a **User token** (**My Account**, **Security**). Do not use an analysis token, and never a token of `admin`. Copy it at once: the server shows it only one time.

### 3. Connect the Foundry

Open **Administration**, then **Settings**, and find the **SonarQube** card. Three settings:

| Setting | In Settings | Default |
|---|---|---|
| `sonar.url` | **SonarQube server** | not set |
| `sonar.scanner` | **How the scanner starts** | `docker` |
| `sonar.scanner_image` | **Scanner image** | `sonarsource/sonar-scanner-cli` |

Set the address of your server, for example `http://127.0.0.1:9000`. Plain `http` is accepted only for this computer (`localhost`, `127.0.0.x` or `[::1]`). Any other address needs `https`, for example `https://sonar.example.org`. An address with a user name, a password, `?` or `#` is refused. With no address, nothing changes. When the scanner runs in Docker and the server is on the same computer, the scanner reaches it as `host.docker.internal`.

### 4. Store the token

Under the **SonarQube** card is the panel **SonarQube token**. Type the token in the **New token** field and choose **Save token**. The Foundry keeps it in the macOS Keychain, as the item `spaghetti-code-foundry` / `sonar-token` (or in the secret file), and never shows it again. The panel says "Token: set on …" or "Token: not set". To remove it, choose **Remove token**.

### 5. Check the connection

Choose **Check connection**. It uses the saved address and the stored token, and runs no scan. The answer is one of:

- **Reachable**: a scan can work.
- **Wrong token**: store a user token of `scf-scanner`, then check again.
- **Missing rights**: give the user Execute Analysis and Create Projects.
- **Not reachable**: check the address and that the server runs.

### 6. Switch scanning on or off for a repository

Open **Repositories**, choose the repository, then **Edit** and **Run settings**. The switch **Scan with SonarQube** is on by default once a server is set. The **SonarQube** line next to it shows "Project made (…)", "Not made yet: made at the next scan", "Off" or "No server set in Settings". The project key is `scf-repo-<id>`. Switching off does not delete the project on the server.

### 7. Let the daily release scan and fix

The daily release (`release-daily`) scans `develop` after its tests and build pass, and before the release pull request is opened. Then it tries to fix the findings. What happens to each severity:

| Severity | Fixed? | Can it be an exception? |
|---|---|---|
| Blocker | Always, even when it looks wrong | No: an entry is ignored |
| High | Always, even when it looks wrong | No: an entry is ignored |
| Medium | Yes | Yes, only when Claude and Codex both say SonarQube is wrong |
| Low | Only when the fix is small and safe | No |
| Info | Never | Counted in the report; left out of `sonar-findings.json` and of the automatic fixes |

These flow variables of `release-daily` set it:

- `sonar_fix` (`yes`): set it to `no` to switch the fixing off.
- `sonar_fix_size` (10 by default, 1 to 50): how many findings Claude gets at once.
- `sonar_learn_size` (30 by default): how many learned rules to keep (see step 8).

The fix loop runs on a local branch, in at most 3 rounds. In each round Claude fixes a batch, a guard checks that nothing is hidden, the tests run, the code is scanned again, and Codex reviews the change. A fix that fails a check is dropped. Only fixes that pass are kept.

Kept fixes reach `develop` only when the checks and tests pass again and the push is confirmed. If that fails, the fixes stay on the local branch, `develop` is as it was, and the pull request says why.

### 8. The exceptions file and learned rules

The exceptions file is `docs/SONAR_EXCEPTIONS.md` in the repository. It lists Medium findings that Claude and Codex both said were wrong. The Foundry writes it, and nobody edits it by hand. An entry counts only while the flagged code keeps the same fingerprint. When that code changes, the finding is open again.

Learned rules: for each rule it fixed, the Foundry adds one short line to `CLAUDE.md` (or `AGENTS.md`), between the markers `<!-- spaghetti-code-foundry:sonar-rules:begin -->` and `<!-- spaghetti-code-foundry:sonar-rules:end -->`. A line is added only when Codex approves it. Text outside the markers is never changed.

### 9. Read the daily pull request

The release pull request has a section "SonarQube on `develop`":

- the open findings per severity;
- the open Blockers and Highs, up to 20, then "… and N more";
- **SonarQube fixes**: either "delivered to `develop`" or "not delivered", with the reason, and the lines **Fixed** and **Still open** with a count for each severity;
- the entries the run added to `docs/SONAR_EXCEPTIONS.md`;
- "Found again despite a learned rule", when a finding comes back for a rule that already has a learned line.

## Check that it worked

- **Check connection** says **Reachable**.
- The **SonarQube** line of the repository says "Project made (…)".
- The next release pull request has the SonarQube section.
- The run folder of the daily release has `sonar-scan.log` and `sonar-findings.json`.

## When something is wrong

| What you see | What to do |
|---|---|
| **Not reachable**: "could not connect to the server", "the server did not answer within 10 seconds", or "the server status is …" | Check the address, and that the server runs and has finished starting. Run the `curl` of step 1 against the same address. A redirect is not followed: use the final address. |
| **Wrong token**: "the server does not accept the token", "the token does not log in" or "no token is stored" | Make a user token of `scf-scanner` and save it again (step 4). |
| **Missing rights**: "the token's user lacks: …" | Give the user the right it names in SonarQube. If the line says to use a user token, not an analysis token, make a user token. |
| **Not scanned** in the pull request, with a reason | See the reasons below. |
| **SonarQube: … not scanned** on Your turn | The release could not be scanned. The item names the cause: "the SonarQube server does not answer", "the SonarQube server timed out", "the SonarQube server refused the token", "no SonarQube token is stored" or "the scanner could not run". Do what the item says. There is one item for each open period; the first scanned release removes it. |

The section "SonarQube on `develop`" says **Not scanned** with one of these reasons:

- "the server does not accept the token" or "the token may not run analyses": fix the token (steps 2 and 4);
- "Docker is not available" or "the scanner (sonar-scanner) is not installed": start Docker, or install the scanner if `sonar.scanner` is `local`;
- "the scanner ran too long and was stopped" or "the analysis did not finish in time": run it again, and check the server;
- "the scan was cancelled": the run was cancelled;
- "the findings could not be read in full": run it again;
- "the checkout is not the one that was tested": the code changed after the tests; the next run scans it.

A failed scan never holds the release. The run log says `sonar: NOT SCANNED — …; the release goes on`.

## Next steps

- [SonarQube in the user guide](/guide/#sonarqube)
- [Run the daily release](/how-to/daily-release/)
- [Troubleshoot a run](/how-to/troubleshoot/)
- [SonarQube setup](../../../docs/SONARQUBE_SETUP.md): the full server setup
