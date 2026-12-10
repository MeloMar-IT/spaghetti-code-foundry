import { isSonarUrl } from "./config.js";
import { appBase } from "./public-url.js";
import { isSonarObject, NOT_SONAR, SONAR_CHECK_TIMEOUT_MS, sonarCall, sonarWhyMessage, type SonarCheckOptions, type SonarFetch } from "./sonar-check.js";

/**
 * Makes one private SonarQube project (#1223). It runs no scan and does not know the Keychain: the caller gives the token.
 * Every message is fixed text; nothing the server says, and neither the token nor the address, reaches it.
 * A key that exists already counts as success (the server answers 400; `components/show` then finds the key), so a second
 * call is harmless.
 */
export interface SonarProjectSpec {
  key: string;
  name: string;
}
export type SonarCreateResult = { ok: true; existed: boolean } | { ok: false; message: string };

/** Makes the project. Never throws. */
export async function createSonarProject(url: string, token: string | undefined, spec: SonarProjectSpec, opts: SonarCheckOptions = {}): Promise<SonarCreateResult> {
  const base = appBase(url);
  if (!base || !isSonarUrl(base)) return { ok: false, message: "the SonarQube server address is not valid" };
  if (token === undefined) return { ok: false, message: "no SonarQube token is stored" };
  const timeoutMs = opts.timeoutMs ?? SONAR_CHECK_TIMEOUT_MS;
  const doFetch: SonarFetch = opts.fetch ?? ((u, init) => fetch(u, init));
  const signal = AbortSignal.timeout(timeoutMs);
  const auth = `Basic ${Buffer.from(`${token}:`).toString("base64")}`;

  const body = new URLSearchParams({ project: spec.key, name: spec.name, visibility: "private" }).toString();
  const made = await sonarCall(
    doFetch,
    `${base}/api/projects/create`,
    { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json", authorization: auth }, body },
    signal,
  );
  if (made.ok) {
    // only the key asked for counts: an answer with another key, or none, is not a made project
    const project = isSonarObject(made.data) ? made.data.project : undefined;
    return isSonarObject(project) && project.key === spec.key ? { ok: true, existed: false } : { ok: false, message: NOT_SONAR };
  }
  if (made.why === "http" && made.status === 401) return { ok: false, message: "the server does not accept the token" };
  if (made.why === "http" && made.status === 403) return { ok: false, message: "the token's user may not create projects: give it Create Projects" };
  if (made.why !== "http" || made.status !== 400) return { ok: false, message: sonarWhyMessage(made, timeoutMs) };

  // 400: most likely the key exists already. Ask for the component (the scanner user may not search projects).
  const shown = await sonarCall(
    doFetch,
    `${base}/api/components/show?component=${encodeURIComponent(spec.key)}`,
    { method: "GET", headers: { accept: "application/json", authorization: auth } },
    signal,
  );
  if (shown.ok) {
    const component = isSonarObject(shown.data) ? shown.data.component : undefined;
    if (isSonarObject(component) && component.key === spec.key) return { ok: true, existed: true };
    return { ok: false, message: "the server refused to make the project" };
  }
  if (shown.why === "http" && shown.status === 404) return { ok: false, message: "the server refused to make the project (HTTP 400)" };
  return { ok: false, message: sonarWhyMessage(shown, timeoutMs) };
}
