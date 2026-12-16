// The container service (#1450): request checks, the docker calls, the per-run queue and the time limit. In-memory docker, fake clock.
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { checkToolsArgs, credentialsArgs } from "../src/containers/args.js";
import { NAME, harness, hold, idOf, imageId, makeRoot } from "./containers-helpers.js";

const root = makeRoot();
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("a request is checked strictly", () => {
  const bad: [string, unknown][] = [
    ["an unknown op", { op: "exec", runId: "a" }],
    ["a mounts field", { op: "start", runId: "a", mounts: ["/"] }],
    ["an image field", { op: "start", runId: "a", image: "x" }],
    ["an args field", { op: "start", runId: "a", args: ["--privileged"] }],
    ["a privileged field", { op: "start", runId: "a", privileged: true }],
    ["a run id with a slash", { op: "status", runId: "a/b" }],
    ["a run id of 129 characters", { op: "status", runId: "a".repeat(129) }],
    ["lines 0", { op: "logs", runId: "a", lines: 0 }],
    ["lines 1001", { op: "logs", runId: "a", lines: 1001 }],
    ["lines 2.5", { op: "logs", runId: "a", lines: 2.5 }],
    ["lines on stop", { op: "stop", runId: "a", lines: 5 }],
    ["text that is not JSON", "not json secret-text"],
    ["a line of 65 KiB", `{"op":"status","runId":"${"a".repeat(65 * 1024)}"}`],
  ];
  it.each(bad)("refuses %s, logs it without the request, and calls no docker", async (_what, body) => {
    const h = harness(root);
    expect(await h.req(body)).toMatchObject({ ok: false });
    expect(h.events).toEqual([{ kind: "refused" }]);
    expect(h.logs).toHaveLength(1);
    expect(h.logs[0]).toMatch(/^refused a request: /);
    expect(h.logs[0]).not.toMatch(/secret-text|privileged|mounts/);
    expect(h.mem.calls).toEqual([]);
  });
});

describe("the mounts of a start (#1451)", () => {
  it("refuses a start when the exchange folders of the run are missing, and calls no docker run", async () => {
    const h = harness(root);
    rmSync(join(h.runDir, "container"), { recursive: true });
    expect(await h.req({ op: "start", runId: "r1" })).toMatchObject({ ok: false, error: expect.stringMatching(/container folder/) });
    expect(h.mem.calls.filter((c) => c[0] === "run")).toEqual([]);
  });

  it("mounts the request folder and the tools and hooks read-only, and starts the runner", async () => {
    const h = harness(root);
    expect(await h.req({ op: "start", runId: "r1" })).toEqual({ ok: true, state: "running" });
    const a = h.mem.calls.find((c) => c[0] === "run") ?? [];
    const mounts = a.filter((_, i) => a[i - 1] === "--mount");
    expect(mounts.filter((m) => m.endsWith(",readonly")).map((m) => /target=(\S+?),/.exec(m)?.[1])).toEqual(["/scf/requests", "/scf/tools", "/scf/hooks", "/scf/dist", "/scf/package.json", "/scf/node_modules/yaml", "/scf/node_modules/zod", "/scf/cache/shared"]);
    expect(mounts.find((m) => m.includes("target=/scf/cache/run"))).not.toContain("readonly");
    expect(mounts.find((m) => m.includes("target=/scf/results"))).not.toContain("readonly");
    expect(a.slice(-3)).toEqual(["/scf/tools/containers/step-runner.mjs", "serve", "7200"]);
  });
});

describe("start, stop, status and logs", () => {
  it("starts a run with the builder's arguments, and keeps a running container", async () => {
    const h = harness(root, { now: () => 1_000_000 });
    expect(await h.req({ op: "start", runId: "r1" })).toEqual({ ok: true, state: "running" });
    const runs = h.mem.calls.filter((c) => c[0] === "run");
    expect(runs).toHaveLength(1);
    const a = runs[0] ?? [];
    expect(a).toContain(NAME);
    expect(a).toContain(`scf.deadline=${1_000_000 + 120 * 60_000}`);
    expect(a.filter((x) => x === "--mount")).toHaveLength(12);
    expect(a).not.toContain("--privileged");
    expect(await h.req({ op: "start", runId: "r1" })).toEqual({ ok: true, state: "running" });
    expect(h.mem.calls.filter((c) => c[0] === "run")).toHaveLength(1);
    await h.req({ op: "stop", runId: "r1" });
  });

  it("removes a container that exited, and starts again", async () => {
    const h = harness(root);
    await h.req({ op: "start", runId: "r1" });
    const box = h.mem.boxes.get(NAME);
    if (!box) throw new Error("the container was not made");
    box.status = "exited";
    const oldId = idOf(h.mem, NAME);
    expect(await h.req({ op: "start", runId: "r1" })).toEqual({ ok: true, state: "running" });
    expect(h.mem.calls.filter((c) => c[0] === "run")).toHaveLength(2);
    expect(h.mem.calls).toContainEqual(["rm", "-f", "-v", oldId]); // removed by its id
    await h.req({ op: "stop", runId: "r1" });
  });

  it("refuses a run that is unknown or has no workspace, without calling docker", async () => {
    const h = harness(root);
    expect(await h.req({ op: "start", runId: "nope" })).toMatchObject({ ok: false });
    rmSync(join(h.runDir, "workspace"), { recursive: true });
    expect(await h.req({ op: "start", runId: "r1" })).toMatchObject({ ok: false });
    expect(h.mem.calls).toEqual([]);
  });

  it("stops with rm -f, and reports absent only for 'No such object'", async () => {
    const h = harness(root);
    await h.req({ op: "start", runId: "r1" });
    expect(await h.req({ op: "status", runId: "r1" })).toEqual({ ok: true, state: "running" });
    const id = idOf(h.mem, NAME);
    expect(await h.req({ op: "stop", runId: "r1" })).toEqual({ ok: true, state: "stopped" });
    expect(h.mem.calls.find((c) => c[0] === "rm")).toEqual(["rm", "-f", "-v", id]);
    expect(await h.req({ op: "status", runId: "r1" })).toEqual({ ok: true, state: "absent" });
    await h.req({ op: "start", runId: "r1" });
    h.mem.fail.add("inspect");
    const failed = await h.req({ op: "status", runId: "r1" });
    expect(failed).toMatchObject({ ok: false });
    expect(failed).not.toHaveProperty("state");
    h.mem.fail.delete("inspect");
    h.mem.fail.add("ps");
    expect(await h.req({ op: "status", runId: "r1" })).toMatchObject({ ok: false, error: expect.stringMatching(/docker failed/) });
  });

  it.each(["error: no such object", "Error: No such object"])("takes '%s' for a container that is not there", async (wording) => {
    const h = harness(root);
    h.mem.noSuchObject = wording; // Docker 29 writes it in lower case
    expect(await h.req({ op: "status", runId: "r1" })).toEqual({ ok: true, state: "absent" });
    expect(await h.req({ op: "start", runId: "r1" })).toMatchObject({ ok: true });
    await h.req({ op: "stop", runId: "r1" });
  });

  it("reads the logs with --tail, 100 lines by default", async () => {
    const h = harness(root);
    await h.req({ op: "start", runId: "r1" });
    const five = await h.req({ op: "logs", runId: "r1", lines: 5 });
    expect(five).toMatchObject({ ok: true });
    expect(h.mem.calls.at(-1)).toEqual(["logs", "--tail", "5", idOf(h.mem, NAME)]);
    expect(((five as { logs: string }).logs.match(/\n/g) ?? []).length).toBe(5);
    await h.req({ op: "logs", runId: "r1" });
    expect(h.mem.calls.at(-1)).toEqual(["logs", "--tail", "100", idOf(h.mem, NAME)]);
    await h.req({ op: "stop", runId: "r1" });
  });

  it("gives a short error when docker fails", async () => {
    const h = harness(root);
    h.mem.fail.add("run");
    const r = await h.req({ op: "start", runId: "r1" });
    expect(r).toMatchObject({ ok: false });
    expect((r as { error: string }).error.length).toBeLessThanOrEqual(500);
  });

  it("removes what an unknown outcome of docker run left, so a retry makes one container", async () => {
    const h = harness(root);
    h.mem.failAfterRun = true;
    expect(await h.req({ op: "start", runId: "r1" })).toMatchObject({ ok: false });
    expect([...h.mem.boxes.keys()]).toEqual([]);
    h.mem.failAfterRun = false;
    expect(await h.req({ op: "start", runId: "r1" })).toMatchObject({ ok: true });
    expect([...h.mem.boxes.keys()]).toEqual([`${NAME}-proxy`, NAME]);
    await h.req({ op: "stop", runId: "r1" });
  });

  it("answers busy for the requests beyond eight that wait for one run (held docker, so no timing)", async () => {
    const h = harness(root);
    const gate = hold(h.mem, "run");
    const requests = Array.from({ length: 12 }, () => h.req({ op: "start", runId: "r1" }));
    await gate.arrived;
    gate.release();
    const answers = await Promise.all(requests);
    expect(answers.filter((r) => !r.ok && /busy/.test(r.error))).toHaveLength(4);
    expect(answers.filter((r) => r.ok)).toHaveLength(8);
  });
});

describe("the time limit", () => {
  // the deadline is 5 × 20 ms of fake time
  beforeEach(() => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] }));
  afterEach(() => vi.useRealTimers());
  const short = { minuteMs: 20 };
  const cfg = { max_minutes: 5 };

  it("removes the container by itself when its time is up", async () => {
    const h = harness(root, short, cfg);
    await h.req({ op: "start", runId: "r1" });
    const id = idOf(h.mem, NAME);
    await vi.advanceTimersByTimeAsync(100);
    await h.waitFor("expired");
    expect(h.mem.calls).toContainEqual(["rm", "-f", "-v", id]);
    expect(h.mem.boxes.size).toBe(0);
  });

  it("does not remove a container that replaced the one it was armed for", async () => {
    const h = harness(root, short, cfg);
    await h.req({ op: "start", runId: "r1" });
    const box = h.mem.boxes.get(NAME);
    if (!box) throw new Error("the container was not made");
    box.id = "other-id";
    await vi.advanceTimersByTimeAsync(100);
    await h.waitFor("expiry-skipped");
    expect(h.mem.calls.filter((c) => c[0] === "rm")).toEqual([]);
    expect(h.mem.boxes.has(NAME)).toBe(true);
  });

  it("tries again after a failed removal, then reports that it could not remove the container", async () => {
    const h = harness(root, short, cfg);
    await h.req({ op: "start", runId: "r1" });
    h.mem.fail.add("rm");
    await vi.advanceTimersByTimeAsync(100);
    // each retry is armed 10 ms of fake time after the last try; the loop is bounded
    for (let i = 0; i < 5 && !h.events.some((e) => e.kind === "expiry-failed"); i++) await vi.advanceTimersByTimeAsync(10);
    await h.waitFor("expiry-failed");
    expect(h.mem.calls.filter((c) => c[0] === "rm")).toHaveLength(3);
  });

  it("keeps the timer when a stop fails, so the expiry still removes the container", async () => {
    const h = harness(root, short, cfg);
    await h.req({ op: "start", runId: "r1" });
    h.mem.fail.add("rm");
    expect(await h.req({ op: "stop", runId: "r1" })).toMatchObject({ ok: false });
    h.mem.fail.delete("rm");
    await vi.advanceTimersByTimeAsync(100);
    await h.waitFor("expired");
    expect(h.mem.boxes.size).toBe(0);
    expect(h.events.map((e) => e.kind)).toEqual(["started", "expired"]);
  });

  it("a stop that succeeds clears the timer", async () => {
    const h = harness(root, short, cfg);
    await h.req({ op: "start", runId: "r1" });
    await h.req({ op: "stop", runId: "r1" });
    await vi.advanceTimersByTimeAsync(200);
    expect(h.events.map((e) => e.kind)).toEqual(["started", "stopped"]);
    expect(h.st.runs.size).toBe(0);
  });
});

describe("the credentials of a start (#1452)", () => {
  // clearly fake values
  const CRED_A = "fake-credential-value-aaaa";
  const CRED_B = "fake-credential-value-bbbb";
  const creds = [
    { id: "claude", value: CRED_A },
    { id: "github", value: CRED_B },
  ];
  const nothingSecret = (h: ReturnType<typeof harness>, answer?: unknown) => {
    const everything = JSON.stringify({ calls: h.mem.calls, logs: h.logs, events: h.events, answer });
    for (const v of [CRED_A, CRED_B]) expect(everything).not.toContain(v);
  };

  it("writes them with one `docker exec -i` after the run, as stdin only", async () => {
    const h = harness(root);
    const answer = await h.req({ op: "start", runId: "r1", credentials: creds });
    expect(answer).toEqual({ ok: true, state: "running" });
    expect(h.mem.calls.map((c) => c[0]).filter((c) => c === "run" || c === "exec")).toEqual(["run", "exec"]);
    expect(h.mem.calls.at(-1)).toEqual(credentialsArgs(idOf(h.mem, NAME), 501, 20));
    expect(JSON.parse(h.mem.inputs[0] ?? "null")).toEqual(creds);
    expect(h.logs.join("\n")).toContain("with the credentials claude, github");
    nothingSecret(h, answer);
    await h.req({ op: "stop", runId: "r1" });
  });

  it("calls no exec for a start without credentials", async () => {
    const h = harness(root);
    await h.req({ op: "start", runId: "r1" });
    expect(h.mem.calls.some((c) => c[0] === "exec")).toBe(false);
    expect(h.mem.inputs).toEqual([]);
    await h.req({ op: "stop", runId: "r1" });
  });

  it("writes them again when the container is running already", async () => {
    const h = harness(root);
    await h.req({ op: "start", runId: "r1" });
    expect(await h.req({ op: "start", runId: "r1", credentials: creds })).toEqual({ ok: true, state: "running" });
    expect(h.mem.calls.filter((c) => c[0] === "exec")).toHaveLength(1);
    expect(h.mem.calls.filter((c) => c[0] === "run")).toHaveLength(1);
    await h.req({ op: "stop", runId: "r1" });
  });

  it("removes the container and answers with a fixed text when the write fails, and repeats nothing Docker said", async () => {
    const h = harness(root);
    h.o.docker = async (args, t, s, input) => {
      if (args[0] !== "exec") return h.mem.exec(args, t, s, input);
      h.mem.calls.push(args);
      return { code: 1, stdout: "", stderr: `boom ${CRED_A}`, timedOut: false };
    };
    const answer = await h.req({ op: "start", runId: "r1", credentials: creds });
    expect(answer).toEqual({ ok: false, error: "the credentials could not be given to the run container" });
    expect(h.mem.calls.map((c) => c[0]).filter((c) => c === "run" || c === "exec" || c === "rm")).toEqual(["run", "exec", "rm", "rm"]);
    expect(h.mem.boxes.size).toBe(0); // the run container and its proxy
    expect(h.mem.networks.has(NAME)).toBe(false); // the network this start made
    expect(h.st.runs.get("r1")?.timer).toBeUndefined();
    nothingSecret(h, answer);
  });

  it("keeps the expiry timer armed when the write fails and the removal fails too, and a retry works", async () => {
    const h = harness(root);
    h.mem.fail.add("exec");
    h.mem.fail.add("rm");
    expect(await h.req({ op: "start", runId: "r1", credentials: creds })).toMatchObject({ ok: false });
    expect(h.st.runs.get("r1")?.timer).toBeDefined();
    expect(h.mem.boxes.size).toBe(2); // the run container and its proxy
    h.mem.fail.clear();
    expect(await h.req({ op: "start", runId: "r1", credentials: creds })).toEqual({ ok: true, state: "running" });
    expect(h.mem.calls.filter((c) => c[0] === "exec")).toHaveLength(2);
    nothingSecret(h);
    await h.req({ op: "stop", runId: "r1" });
  });

  it("treats a write that times out like one that fails", async () => {
    const h = harness(root);
    h.o.docker = async (args, t, s, input) => (args[0] === "exec" ? { code: 1, stdout: "", stderr: "", timedOut: true } : h.mem.exec(args, t, s, input));
    // `rm` is the one that fails here: the timer must stay
    h.mem.fail.add("rm");
    expect(await h.req({ op: "start", runId: "r1", credentials: creds })).toEqual({ ok: false, error: "the credentials could not be given to the run container" });
    expect(h.st.runs.get("r1")?.timer).toBeDefined();
    expect(h.mem.calls.filter((c) => c[0] === "rm")).toHaveLength(1);
  });

  const invalid: [string, unknown][] = [
    ["a space in a value", [{ id: "claude", value: `${CRED_A} x` }]],
    ["a value of 4097 characters", [{ id: "claude", value: "x".repeat(4097) }]],
    ["a value of 7 characters", [{ id: "claude", value: "1234567" }]],
    ["a duplicate id", [creds[0], { id: "claude", value: CRED_B }]],
    ["an id with a capital", [{ id: "Claude", value: CRED_A }]],
    ["an extra field", [{ id: "claude", value: CRED_A, extra: 1 }]],
    ["nine entries", Array.from({ length: 9 }, (_, i) => ({ id: `c${i}`, value: `${CRED_A}${i}` }))],
  ];
  it.each(invalid)("refuses %s, logs no value and calls no docker", async (_what, credentials) => {
    const h = harness(root);
    const answer = await h.req({ op: "start", runId: "r1", credentials });
    expect(answer).toEqual({ ok: false, error: "refused: not a valid request" });
    expect(h.mem.calls).toEqual([]);
    expect(h.logs).toHaveLength(1);
    expect(h.logs[0]).not.toMatch(/fake-credential|xxxx|1234567/);
  });
});

describe("a start with a Docker of the run's own (#1240)", () => {
  const runCall = (h: ReturnType<typeof harness>): string[] => h.mem.calls.find((c) => c[0] === "run") ?? [];

  it("starts the container with the Docker block, and says so in the log", async () => {
    const h = harness(root);
    expect(await h.req({ op: "start", runId: "r1", docker: true })).toEqual({ ok: true, state: "running" });
    const a = runCall(h);
    expect(a).toContain("seccomp=unconfined");
    expect(a).toContain("FACTORY_OWN_DOCKER=1");
    expect(a).not.toContain("no-new-privileges");
    expect(h.logs.some((l) => l.includes("with its own Docker"))).toBe(true);
    await h.req({ op: "stop", runId: "r1" });
  });

  it("starts without the block when docker is absent", async () => {
    const h = harness(root);
    await h.req({ op: "start", runId: "r1" });
    const a = runCall(h);
    expect(a).toContain("no-new-privileges");
    expect(a).not.toContain("seccomp=unconfined");
    await h.req({ op: "stop", runId: "r1" });
  });

  it.each([["false", false], ["a string", "yes"], ["a number", 1]])("refuses docker as %s and calls no docker", async (_what, value) => {
    const h = harness(root);
    expect(await h.req({ op: "start", runId: "r1", docker: value })).toMatchObject({ ok: false });
    expect(h.mem.calls).toEqual([]);
  });
});

describe("the image of a run (#1462)", () => {
  const CURRENT = "example.invalid/scf-run:test";
  const OLD = "example.invalid/old:1";
  const stored = (ref: string): { ref: string; id: string } => ({ ref, id: imageId(ref) });
  const mk = (h: ReturnType<typeof harness>): string[][] => h.mem.calls.filter((c) => c[0] === "run" || c[0] === "create");
  const withImage = (h: ReturnType<typeof harness>, containerImage: unknown): void => writeFileSync(join(h.runDir, "run.json"), JSON.stringify({ containerImage }));

  it("answers the image of a start to an engine that sent its version, and nothing to one that did not", async () => {
    const h = harness(root, { version: "9.8.7" });
    expect(await h.req({ op: "start", runId: "r1", serverVersion: "9.8.7" })).toEqual({ ok: true, state: "running", image: stored(CURRENT) });
    await h.req({ op: "stop", runId: "r1" });
    expect(await h.req({ op: "start", runId: "r1" })).toEqual({ ok: true, state: "running" });
  });

  it("starts the run container and its proxy with the stored image id, not the configured image", async () => {
    const h = harness(root, { version: "9.8.7" });
    h.mem.images.add(OLD);
    withImage(h, stored(OLD));
    const r = await h.req({ op: "start", runId: "r1", serverVersion: "9.8.7" });
    expect(r).toEqual({ ok: true, state: "running", image: stored(OLD) });
    expect(mk(h).length).toBe(2);
    for (const c of mk(h)) {
      expect(c).toContain(imageId(OLD));
      expect(c).not.toContain(CURRENT);
    }
  });

  it("uses the current image and names the old one when Docker no longer has the stored image", async () => {
    const h = harness(root, { version: "9.8.7" });
    withImage(h, stored(OLD));
    const r = await h.req({ op: "start", runId: "r1", serverVersion: "9.8.7" });
    expect(r).toEqual({ ok: true, state: "running", image: stored(CURRENT), imageGone: stored(OLD) });
    for (const c of mk(h)) expect(c).toContain(CURRENT);
    expect(h.logs.some((l) => l.includes(OLD) && l.includes("gone"))).toBe(true);
  });

  it("refuses the start when Docker fails to look for the stored image, and makes nothing", async () => {
    const h = harness(root, { version: "9.8.7" });
    withImage(h, stored(OLD));
    h.mem.fail.add("image");
    const r = await h.req({ op: "start", runId: "r1", serverVersion: "9.8.7" });
    expect(r.ok === false && r.error).toMatch(/docker failed/);
    expect(mk(h)).toEqual([]);
  });

  it("does not use an invalid stored value", async () => {
    const h = harness(root, { version: "9.8.7" });
    withImage(h, { ref: "Bad Ref", id: "sha256:12" });
    const r = await h.req({ op: "start", runId: "r1", serverVersion: "9.8.7" });
    expect(r).toMatchObject({ ok: true, image: stored(CURRENT) });
    expect(h.logs.some((l) => l.includes("not valid"))).toBe(true);
    expect(h.mem.calls.flat().some((a) => a.includes("Bad Ref") || a.includes("sha256:12"))).toBe(false);
  });

  it("refuses the start when the record of the run cannot be read, so the image is not changed by a guess", async () => {
    const h = harness(root, { version: "9.8.7" });
    writeFileSync(join(h.runDir, "run.json"), "{not json");
    const r = await h.req({ op: "start", runId: "r1", serverVersion: "9.8.7" });
    expect(r.ok === false && r.error).toMatch(/record of the run/);
    expect(mk(h)).toEqual([]);
    expect(h.mem.calls.some((c) => c[0] === "network")).toBe(false);
    h.mem.images.add(OLD);
    withImage(h, stored(OLD));
    expect(await h.req({ op: "start", runId: "r1", serverVersion: "9.8.7" })).toMatchObject({ ok: true, image: stored(OLD) });
  });

  it("undoes the start when the image of the container cannot be read", async () => {
    const h = harness(root, { version: "9.8.7" });
    const exec = h.mem.exec;
    h.o.docker = async (args, t, s, i) => (args[0] === "inspect" && args[2] === "{{.Image}}" ? { code: 0, stdout: "garbage\n", stderr: "", timedOut: false } : exec(args, t, s, i));
    const r = await h.req({ op: "start", runId: "r1", serverVersion: "9.8.7" });
    expect(r.ok === false && r.error).toMatch(/image of the run container/);
    expect(h.mem.boxes.size).toBe(0);
    expect(h.mem.networks.has(NAME)).toBe(false);
  });

  it("answers no image for a container that already runs", async () => {
    const h = harness(root, { version: "9.8.7" });
    await h.req({ op: "start", runId: "r1", serverVersion: "9.8.7" });
    expect(await h.req({ op: "start", runId: "r1", serverVersion: "9.8.7" })).toEqual({ ok: true, state: "running" });
  });
});

describe("the tools check of a start (#1465)", () => {
  const tools = ["claude", "git", "gh"];
  const isCheck = (c: string[]): boolean => c[0] === "exec" && c.includes("check");
  /** A docker whose `check` exec answers as given; every other call is the in-memory docker's. */
  const answering = (h: ReturnType<typeof harness>, r: { code: number; stdout?: string; timedOut?: boolean }) => {
    h.o.docker = async (args, t, s, input) => {
      if (!isCheck(args)) return h.mem.exec(args, t, s, input);
      h.mem.calls.push(args);
      return { code: r.code, stdout: r.stdout ?? "", stderr: "container text", timedOut: r.timedOut === true };
    };
  };

  it("runs one exec of the step runner's check mode after the credentials, and answers ok", async () => {
    const h = harness(root);
    const answer = await h.req({ op: "start", runId: "r1", tools, credentials: [{ id: "claude", value: "fake-credential-value-aaaa" }] });
    expect(answer).toEqual({ ok: true, state: "running" });
    expect(h.mem.calls.map((c) => c[0]).filter((c) => c === "run" || c === "exec")).toEqual(["run", "exec", "exec"]);
    expect(h.mem.calls.at(-1)).toEqual(checkToolsArgs(idOf(h.mem, NAME), tools, 501, 20));
    expect(h.mem.calls.at(-1)).not.toContain("-i");
    expect(h.logs.join("\n")).toContain("checked claude, git, gh");
    await h.req({ op: "stop", runId: "r1" });
  });

  it("makes no check for a start without tools", async () => {
    const h = harness(root);
    expect(await h.req({ op: "start", runId: "r1" })).toEqual({ ok: true, state: "running" });
    expect(h.mem.calls.some(isCheck)).toBe(false);
    await h.req({ op: "stop", runId: "r1" });
  });

  it("removes the container, its proxy and network, and names the missing tools from its own list", async () => {
    const h = harness(root);
    answering(h, { code: 1, stdout: "claude\ngh\n" });
    const answer = await h.req({ op: "start", runId: "r1", tools });
    expect(answer).toMatchObject({ ok: false, error: expect.stringMatching(/^the run image has no claude, gh;/) });
    expect(h.mem.boxes.size).toBe(0);
    expect(h.st.runs.get("r1")?.timer).toBeUndefined();
  });

  const unchecked: [string, { code: number; stdout?: string; timedOut?: boolean }][] = [
    ["a name that was not asked for", { code: 1, stdout: "claude\nnot-a-tool\n" }],
    ["a name that is not a tool", { code: 1, stdout: "curl\n" }],
    ["exit 1 with no name", { code: 1, stdout: "" }],
    ["another exit code", { code: 3, stdout: "claude\n" }],
    ["a time out", { code: 1, stdout: "claude\n", timedOut: true }],
  ];
  it.each(unchecked)("answers a fixed text, repeats nothing the container said, and removes the container for %s", async (_what, r) => {
    const h = harness(root);
    answering(h, r);
    expect(await h.req({ op: "start", runId: "r1", tools })).toEqual({ ok: false, error: "the tools of the run image could not be checked" });
    expect(h.mem.boxes.size).toBe(0);
    expect(JSON.stringify(h.logs)).not.toMatch(/container text|not-a-tool|curl/);
  });

  it("checks a running container again, also after a start without tools and after a failed removal", async () => {
    const h = harness(root);
    await h.req({ op: "start", runId: "r1" }); // no tools: nothing was checked
    expect(await h.req({ op: "start", runId: "r1", tools })).toEqual({ ok: true, state: "running" });
    expect(h.mem.calls.filter(isCheck)).toHaveLength(1);
    await h.req({ op: "stop", runId: "r1" });

    const g = harness(root);
    answering(g, { code: 1, stdout: "claude\n" });
    g.mem.fail.add("rm");
    expect(await g.req({ op: "start", runId: "r1", tools })).toMatchObject({ ok: false });
    expect(g.mem.boxes.size).toBe(2); // the container could not be removed, so it is still there
    g.mem.fail.clear();
    expect(await g.req({ op: "start", runId: "r1", tools })).toMatchObject({ ok: false, error: expect.stringMatching(/^the run image has no claude/) });
    expect(g.mem.calls.filter(isCheck)).toHaveLength(2); // the leftover was not trusted
    expect(g.mem.boxes.size).toBe(0);
  });

  const invalid: [string, unknown][] = [
    ["an unknown tool", ["curl"]],
    ["a repeated tool", ["git", "git"]],
    ["an empty list", []],
    ["a name with a separator", ["git,gh"]],
  ];
  it.each(invalid)("refuses %s and calls no docker", async (_what, list) => {
    const h = harness(root);
    expect(await h.req({ op: "start", runId: "r1", tools: list })).toEqual({ ok: false, error: "refused: not a valid request" });
    expect(h.mem.calls).toEqual([]);
  });

  it("builds the arguments for the fixed list only, and never for root", () => {
    expect(() => checkToolsArgs(NAME, ["git"], 0, 0)).toThrow(/root/);
    expect(() => checkToolsArgs(NAME, ["curl"], 501, 20)).toThrow(/tool list/);
    expect(() => checkToolsArgs(NAME, ["git", "git"], 501, 20)).toThrow(/tool list/);
    expect(() => checkToolsArgs(NAME, [], 501, 20)).toThrow(/tool list/);
    expect(() => checkToolsArgs("--privileged", ["git"], 501, 20)).toThrow(/reference/);
  });
});
