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
/** Why a recorded project could not be checked: no answer, a time limit, a refused token (HTTP 401 or 403), or no token. */
export type SonarUncheckedWhy = "no-answer" | "timeout" | "token-refused" | "no-token";
/** "unknown": the server could not be asked, or gave an answer that says neither. The other reasons name the cause. */
export type SonarProjectFound = "found" | "missing" | "unknown" | SonarUncheckedWhy;

const authorizationOf = (token: string) => `Basic ${Buffer.from(`${token}:`).toString("base64")}`;
const showUrl = (base: string, key: string) => `${base}/api/components/show?component=${encodeURIComponent(key)}`;

/** Whether the server has the project: one `components/show` call. Only HTTP 404 means it is gone. Never throws. */
export async function findSonarProject(url: string, token: string | undefined, key: string, opts: SonarCheckOptions = {}): Promise<SonarProjectFound> {
  const base = appBase(url);
  if (!base || !isSonarUrl(base)) return "unknown";
  if (token === undefined) return "no-token";
  const doFetch: SonarFetch = opts.fetch ?? ((u, init) => fetch(u, init));
  const shown = await sonarCall(
    doFetch,
    showUrl(base, key),
    { method: "GET", headers: { accept: "application/json", authorization: authorizationOf(token) } },
    AbortSignal.timeout(opts.timeoutMs ?? SONAR_CHECK_TIMEOUT_MS),
  );
  if (!shown.ok) {
    if (shown.why === "refused") return "no-answer";
    if (shown.why === "timeout") return "timeout";
    if (shown.why !== "http") return "unknown";
    if (shown.status === 404) return "missing";
    return shown.status === 401 || shown.status === 403 ? "token-refused" : "unknown";
  }
  const component = isSonarObject(shown.data) ? shown.data.component : undefined;
  return isSonarObject(component) && component.key === key ? "found" : "unknown";
}

/** Makes the project. Never throws. */
export async function createSonarProject(url: string, token: string | undefined, spec: SonarProjectSpec, opts: SonarCheckOptions = {}): Promise<SonarCreateResult> {
  const base = appBase(url);
  if (!base || !isSonarUrl(base)) return { ok: false, message: "the SonarQube server address is not valid" };
  if (token === undefined) return { ok: false, message: "no SonarQube token is stored" };
  const timeoutMs = opts.timeoutMs ?? SONAR_CHECK_TIMEOUT_MS;
  const doFetch: SonarFetch = opts.fetch ?? ((u, init) => fetch(u, init));
  const signal = AbortSignal.timeout(timeoutMs);
  const auth = authorizationOf(token);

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
    showUrl(base, spec.key),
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
