# Set up SonarQube Community for the Foundry

This guide starts a SonarQube Community server in Docker, outside the Foundry, and scans a project by hand. The
Foundry has built-in support for it: a connection check, a project for each repository, the daily scan of `develop`,
fixes and an exceptions file. How to use it is in the [user guide](USER_GUIDE.md#sonarqube); how it is built is in
[the design](design/sonarqube/PLAN.md). Section 5 connects the Foundry to the server, and section 6 says what it does
with it. Version details change between SonarQube releases, so check the
[official documentation](https://docs.sonarsource.com/sonarqube-community-build/) for the version you run.

## What you need

- **Docker** with Compose, on a machine that stays on while stories run. A different machine than the one running the
  Foundry is best when that one is busy.
- **About 4 GB of memory** for Docker (the server and its search engine). On Docker Desktop, raise the memory limit in
  its settings if it is lower.
- **On Linux**, three system settings for the search engine (a Mac with Docker Desktop normally needs none of them):

  ```bash
  sudo sysctl -w vm.max_map_count=524288
  sudo sysctl -w fs.file-max=131072
  ```

  Add them to `/etc/sysctl.d/99-sonarqube.conf` to keep them after a restart. The user that runs the container also
  needs open-file and process limits of at least 131072 and 8192.

## 1. Start the server

Make a folder for it, outside any repository, with a `docker-compose.yml`:

```yaml
services:
  db:
    image: postgres:16
    environment:
      POSTGRES_USER: sonar
      POSTGRES_PASSWORD: ${SONAR_DB_PASSWORD}
      POSTGRES_DB: sonar
    volumes:
      - sonar_db:/var/lib/postgresql/data
    healthcheck:
      test: ["CMD-SHELL", "pg_isready -U sonar"]
      interval: 10s
      retries: 10
  sonarqube:
    image: sonarqube:community   # pin a version tag once it works, for example one from Docker Hub
    depends_on:
      db:
        condition: service_healthy
    environment:
      SONAR_JDBC_URL: jdbc:postgresql://db:5432/sonar
      SONAR_JDBC_USERNAME: sonar
      SONAR_JDBC_PASSWORD: ${SONAR_DB_PASSWORD}
    ports:
      - "127.0.0.1:9000:9000"   # only this machine; see "Keep it private"
    volumes:
      - sonar_data:/opt/sonarqube/data
      - sonar_extensions:/opt/sonarqube/extensions
      - sonar_logs:/opt/sonarqube/logs
volumes:
  sonar_db:
  sonar_data:
  sonar_extensions:
  sonar_logs:
```

Put the database password in a file named `.env` in the same folder (never in a repository):

```text
SONAR_DB_PASSWORD=choose-a-long-random-password
```

Start it and wait until it answers:

```bash
docker compose up -d
curl -s http://127.0.0.1:9000/api/system/status
```

The server is ready when the answer contains `"status":"UP"`. The first start takes a few minutes. The built-in
database (H2) is not used here: SonarQube says it is for trials only and cannot be upgraded.

## 2. First login

1. Open `http://127.0.0.1:9000` and sign in as `admin` with the password `admin`.
2. Change the password when it asks. Store the new one in your password manager.

## 3. A user and a token for the Foundry

1. **Administration → Security → Users → Create user.** Name it `scf-scanner`.
2. **Administration → Security → Global Permissions.** Give that user **Execute Analysis** and **Create Projects**.
   Nothing more. The Foundry makes one project for each repository (`scf-repo-<id>`) and does not delete projects.
3. Sign in as `scf-scanner` (a private window helps), open **My Account → Security** and generate a **User token**
   (not a global analysis token, and not a token of `admin`). Give it only the rights of `scf-scanner`: Execute
   Analysis and Create Projects. Name it `scf`. Copy it at once, because the server shows it only one time.
4. Keep the token in your password manager. Then enter it in the Foundry: **Settings › SonarQube**, in the **New token**
   field, and choose **Save token**. The Foundry keeps it in the Keychain, next to the Claude token. Do not put it in a
   repository, a flow, an issue or a chat.

## 4. Try it by hand

Optional: do this on one repository to see what SonarQube reports and how long it takes.

```bash
export SONAR_TOKEN='paste the token here'
cd /path/to/the/repository
docker run --rm \
  -e SONAR_HOST_URL=http://host.docker.internal:9000 \
  -e SONAR_TOKEN \
  -v "$PWD:/usr/src" \
  sonarsource/sonar-scanner-cli \
  -Dsonar.projectKey=trial-scan \
  -Dsonar.sources=src
```

- `host.docker.internal` reaches the server on the same machine from inside Docker Desktop. On Linux add
  `--add-host=host.docker.internal:host-gateway`, or use the server's address.
- `-Dsonar.sources=src` names the folder with the source. Add `-Dsonar.exclusions=` for generated files and test data.
- **Java** needs compiled classes: build first and add `-Dsonar.java.binaries=build/classes` (Gradle) or
  `-Dsonar.java.binaries=target/classes` (Maven). JavaScript and TypeScript need no build.

Read the result in the browser at `http://127.0.0.1:9000/dashboard?id=trial-scan`, or through the API:

```bash
curl -s -u "$SONAR_TOKEN:" "http://127.0.0.1:9000/api/issues/search?componentKeys=trial-scan&resolved=false&ps=20"
curl -s -u "$SONAR_TOKEN:" "http://127.0.0.1:9000/api/qualitygates/project_status?projectKey=trial-scan"
```

Note the time the scan took and how many findings it reported. Delete the trial project when you are done
(**Project Settings → Deletion**), so it does not sit on the server.

A first scan counts every line as new code, so the quality gate result on a trial project is not meaningful. The
Foundry does not use the quality gate: the daily release lists the open findings for each severity.

## Keep it private

- The port is published on `127.0.0.1` only. To scan from another machine, put the server behind a VPN or a reverse
  proxy with HTTPS, not on the open internet.
- The source goes only to your own server. Check **Administration → Configuration → General → Telemetry** (the name
  may differ in your version) and decide whether usage data may be sent.
- Use the `scf-scanner` user for the Foundry. Never use the `admin` account or its token.

## Keep it running

- **Upgrade:** pin the image tag, read the release notes, back up the `sonar_db` volume, then change the tag and run
  `docker compose up -d`. Upgrade one minor version at a time unless the notes say otherwise.
- **Back up:** `docker compose exec db pg_dump -U sonar sonar > sonar-backup.sql` while the server runs, kept off the
  machine.
- **Stop or remove:** `docker compose down` stops it and keeps the data. `docker compose down -v` also deletes all data.
- **Logs:** `docker compose logs -f sonarqube`.

## Problems

| What you see | Likely cause |
|---|---|
| The container stops with a message about `vm.max_map_count` | The Linux setting in "What you need" is missing. |
| The server never reaches `UP`, or restarts | Too little memory for Docker. Raise it to 4 GB or more. |
| `Not authorized` from the scanner | A wrong or expired token, or the user lacks Execute Analysis. |
| The scan says it found no sources | `sonar.sources` points to a folder that does not exist in the repository. |
| Java files are skipped | `sonar.java.binaries` is missing or the code was not compiled. |
| Check connection says **Wrong token** | No token is stored, or the token is revoked, mistyped or from another server. Create a user token of `scf-scanner` (section 3) and save it. |
| Check connection says **Missing rights** | The token is an analysis token, or its user lacks Execute Analysis or Create Projects. Use a user token of `scf-scanner` with both rights. |
| Check connection says **Not reachable** | The address is wrong, the server is down or still starting, it did not answer within 10 seconds, or it sent a redirect (not followed: use the final address). Run the `curl` of section 1 against the same address. |

## 5. Connect the Foundry

1. Sign in to the Foundry as an admin and open **Settings › SonarQube**.
2. Enter the server address and save. A server on another computer needs `https://`. Plain `http://` is accepted only
   for this computer, for example `http://127.0.0.1:9000`; the Foundry refuses other addresses.
3. Save the token (section 3, step 4), if it is not stored yet.
4. Choose **Check connection**. It asks the server for its status and for the user of the token, and runs no scan. It
   uses the saved address and the stored token. **Reachable** means a scan can work. For the other answers, see
   [Problems](#problems).

## 6. What the Foundry does with it

Once the address is set and the token is stored, each repository gets a project, and a **Scan with SonarQube** switch
in its Run settings (on by default). The daily release scans `develop`, lists the findings in the release pull
request, and fixes them when the flow variable `sonar_fix` is `yes` (the default). Medium findings that Claude and
Codex both call wrong go into `docs/SONAR_EXCEPTIONS.md`. For each rule it fixed, the Foundry also adds one learned
line to `CLAUDE.md` (or `AGENTS.md`), when Codex approves it. The details are in the
[user guide](USER_GUIDE.md#sonarqube). A step-by-step guide is on the website:
[How to scan and fix your code with SonarQube](../website/content/how-to/sonarqube.md).
