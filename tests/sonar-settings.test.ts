import { describe, expect, it } from "vitest";
import { ConfigSchema, SCANNER_IMAGE_RE, SONAR_URL_MESSAGE, isSonarUrl, parseConfigText, sonarUrl } from "../src/config.js";
import { describeSettings, isCovered } from "../src/settings/describe.js";

const DIGEST = `sonarsource/sonar-scanner-cli@sha256:${"a".repeat(64)}`;

describe("sonar settings (#1321)", () => {
  it("defaults, with no address", () => {
    const sonar = ConfigSchema.parse({}).sonar;
    expect(sonar).toEqual({ scanner: "docker", scanner_image: "sonarsource/sonar-scanner-cli" });
    expect("url" in sonar).toBe(false);
    expect(parseConfigText("concurrency: 2\n", "/x/config.yaml").sonar).toEqual(sonar);
  });

  it("accepts https and this computer's http", () => {
    for (const u of ["http://127.0.0.1:9000", "http://localhost:9000", "http://[::1]:9000", "https://sonar.example.org/sq", "http://127.1.2.3:9000"]) expect(isSonarUrl(u), u).toBe(true);
  });

  it("refuses everything else", () => {
    const bad = ["http://nas.local:9000", "ftp://x", "https://user@x", "https://x/?a=1", "https://x/#f", "https://x/?", "", "not a url", "https://x/\u0007", " https://x", `https://x/${"a".repeat(2049)}`, "http://127.0.0.1.evil.org"];
    for (const u of bad) expect(isSonarUrl(u), u).toBe(false);
  });

  it("schema: empty address is not set; a refused one gets the message at sonar.url", () => {
    expect(ConfigSchema.safeParse({ sonar: { url: "" } }).success).toBe(true);
    const r = ConfigSchema.safeParse({ sonar: { url: "http://nas.local:9000" } });
    expect(r.success).toBe(false);
    const issue = r.error?.issues[0];
    expect(issue?.path).toEqual(["sonar", "url"]);
    expect(issue?.message).toBe(SONAR_URL_MESSAGE);
  });

  it("scanner and unknown keys", () => {
    expect(ConfigSchema.parse({ sonar: { scanner: "local" } }).sonar.scanner).toBe("local");
    expect(ConfigSchema.safeParse({ sonar: { scanner: "podman" } }).success).toBe(false);
    expect(ConfigSchema.safeParse({ sonar: { token: "x" } }).success).toBe(false);
  });

  it("scanner_image", () => {
    for (const i of ["--rm", "a b", "Image:Tag", ""]) expect(ConfigSchema.safeParse({ sonar: { scanner_image: i } }).success, i).toBe(false);
    for (const i of ["sonarsource/sonar-scanner-cli:11", DIGEST]) expect(ConfigSchema.safeParse({ sonar: { scanner_image: i } }).success, i).toBe(true);
    expect(SCANNER_IMAGE_RE.test(`${"a".repeat(10_000)}!`)).toBe(false);
  });

  it("sonarUrl", () => {
    expect(sonarUrl(ConfigSchema.parse({}))).toBeUndefined();
    expect(sonarUrl(ConfigSchema.parse({ sonar: { url: "" } }))).toBeUndefined();
    expect(sonarUrl(ConfigSchema.parse({ sonar: { url: "https://sonar.example.org/sq" } }))).toBe("https://sonar.example.org/sq");
  });

  it("is described as generated settings", () => {
    expect(isCovered("sonar.url")).toBe(true);
    const by = (k: string) => describeSettings().find((s) => s.key === k);
    expect(by("sonar.url")).toMatchObject({ kind: "text", optional: true, effect: "now", control: "generated" });
    expect(by("sonar.scanner")).toMatchObject({ kind: "choice", choices: ["docker", "local"], default: "docker" });
    expect(by("sonar.scanner_image")).toMatchObject({ kind: "text", default: "sonarsource/sonar-scanner-cli" });
  });
});
