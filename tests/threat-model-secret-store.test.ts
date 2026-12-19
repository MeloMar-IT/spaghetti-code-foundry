import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// The threat model must say where the tokens are kept, also without the macOS Keychain (#1361), and what the
// encrypted secret file does not protect against.

const doc = readFileSync("docs/THREAT_MODEL.md", "utf8");
const lines = doc.split("\n");
const HEADING = "## Encrypted secret file without the Keychain (#1234)";

/** The lines of a `## ` section, up to the next one. Empty when the heading is not there. */
function section(heading: string): string[] {
  const start = lines.indexOf(heading);
  if (start < 0) return [];
  const end = lines.findIndex((l, i) => i > start && l.startsWith("## "));
  return lines.slice(start, end < 0 ? lines.length : end);
}

/** The bullet of a section with this bold label, or an empty text. */
const bullet = (heading: string, label: string): string =>
  section(heading).find((l) => l.startsWith(`- **${label}**`)) ?? "";

describe("threat model: the secret store (#1361)", () => {
  it("does not claim that a token is never written to a file", () => {
    expect(doc).not.toContain("is never written to a file");
  });

  it("says where the Claude token is kept on macOS and on other systems", () => {
    const line = lines.find((l) => l.includes("claude-oauth-token") && l.includes("#977")) ?? "";
    expect(line).toContain("On macOS it is a generic password item");
    expect(line).toContain("On other systems it is an encrypted item in `secrets.json`");
    expect(line).toContain("both the credential key and that file");
    expect(line).toContain("in plain text");
    expect(line).toContain('"Encrypted secret file without the Keychain (#1234)"');
  });

  it("names both secret stores and every use of the SonarQube token", () => {
    const line = bullet("## SonarQube projects on a shared server (#1223)", "The token.");
    for (const part of ["macOS Keychain", "secrets.json", "check the connection", "look up a project", "make a project", "daily scan", "sonar_fix_rescan"]) {
      expect(line, part).toContain(part);
    }
    expect(line).not.toContain("only when a project is made");
  });

  it("says where the key is kept", () => {
    const line = bullet(HEADING, "Where the key is kept.");
    for (const part of ["outside the data folder", "SCF_CREDENTIAL_KEY_FILE", "systemd credential", "Docker secret", "never written by the Foundry", "not part of a backup bundle"]) {
      expect(line, part).toContain(part);
    }
  });

  it("says what key loss means", () => {
    const line = bullet(HEADING, "Key loss.");
    for (const part of ["nothing in the Foundry or in a backup recovers them", "apart from the data folder and its backups", "got again from its service", "not made with the current credential key"]) {
      expect(line, part).toContain(part);
    }
  });

  it("says which key a backup needs", () => {
    const line = bullet(HEADING, "Backups and recovery.");
    for (const part of ["only when it is encrypted with a passphrase", "never holds the key", "the key that its `secrets.json` was encrypted with", "until `scf credential rotate-key` runs or a secret is stored", "Keep each key", "SCF_CREDENTIAL_OLD_KEY_FILE"]) {
      expect(line, part).toContain(part);
    }
  });

  it("says what key rotation does not do", () => {
    const line = bullet(HEADING, "Key rotation.");
    for (const part of ["does not touch backups", "still open with the old key", "replaced at its service"]) {
      expect(line, part).toContain(part);
    }
  });

  it("does not claim protection against a process that reads the key and the file", () => {
    const line = bullet(HEADING, "A process that can read both the key and the file.");
    for (const part of ["only a copy of the data folder taken without the key", "master key", "secrets.json", "as root", "the Foundry server while it runs"]) {
      expect(line, part).toContain(part);
    }
  });

  it("keeps the section name that the user guide refers to", () => {
    expect(lines.filter((l) => l === HEADING)).toHaveLength(1);
    expect(readFileSync("docs/USER_GUIDE.md", "utf8")).toContain('"Encrypted secret file without the Keychain');
  });

  it("points from the backup section to the credential key", () => {
    expect(bullet("## Moving, backups and one active install (#1047)", "Secrets.")).toContain("credential key");
  });
});
