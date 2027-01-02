// The releases group of the GitLab code platform (#2203): GitLab releases (id = the tag name), release links (asset id = the link id)
// and generic packages (the bytes of an uploaded file). A draft is an "upcoming" release: its released_at lies in the far future, and
// publishing sets released_at to now. Files go to content-addressed package paths, so a link always serves the bytes it was made with.

import { createHash } from "node:crypto";
import { constants } from "node:fs";
import fsp from "node:fs/promises";
import { abortReason, badAnswer, isoDate, projectPath, validProject } from "./gitlab-client.js";

/** The released_at of a draft. GitLab calls a release with a date in the future "upcoming". */
export const DRAFT_RELEASED_AT = "2999-12-31T00:00:00.000Z";
export const MAX_UPLOAD_BYTES = 100 * 1024 * 1024;
export const PACKAGE_NAME = "scf-release-files";
const MAX_RELEASES = 1000;
const READ_CHUNK = 1024 * 1024;
const PACKAGE_VERSION = /^[\w+-]+(?:\.[\w+-]+)*$/;
const COMMIT = /^[0-9a-f]{7,64}$/;

const defaultFs = {
  // O_NONBLOCK: opening a FIFO must not wait for a writer; fstat then refuses it. O_NOFOLLOW: a symlink is not followed.
  open: (p) => fsp.open(p, constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0)),
  fstat: (h) => h.stat(),
  read: (h, buf, off, len) => h.read(buf, off, len, null),
  close: (h) => h.close(),
};

const sha256 = (v) => createHash("sha256").update(v).digest("hex");

/**
 * The package file name of an upload: 32 hex digits of the SHA-256 of the asset name, a NUL and the bytes. The name is part of it, so
 * two assets with the same bytes under different names get different package paths, and so different link URLs (GitLab needs them unique).
 */
export function contentName(assetName, bytes) {
  const h = createHash("sha256");
  h.update(assetName, "utf8");
  h.update(Buffer.from([0]));
  h.update(bytes);
  return h.digest("hex").slice(0, 32);
}

/** The package version for a tag: the tag when GitLab accepts it as a version, otherwise `sha256-` and 32 hex digits of its hash. */
export function packageVersion(tag) {
  return tag.length <= 255 && PACKAGE_VERSION.test(tag) ? tag : `sha256-${sha256(tag).slice(0, 32)}`;
}

/**
 * Reads the file once through an opened handle: it must be a regular file, and at most 100 MiB are read, whatever its size said.
 * The message never holds the path. `fs` is for tests: { open, fstat, read, close }. Answers the bytes.
 */
export async function readUpload(file, fs = defaultFs, signal = undefined) {
  const refused = () => new Error("the file cannot be read or is larger than 100 MiB");
  let handle;
  try {
    handle = await fs.open(file);
    const st = await fs.fstat(handle);
    if (!st?.isFile?.() || !(st.size <= MAX_UPLOAD_BYTES)) throw refused();
    const chunks = [];
    let used = 0;
    while (used <= MAX_UPLOAD_BYTES) {
      if (signal?.aborted) throw abortReason(signal);
      const want = Math.min(READ_CHUNK, MAX_UPLOAD_BYTES + 1 - used);
      const buf = Buffer.allocUnsafe(want);
      const got = await fs.read(handle, buf, 0, want);
      const n = got?.bytesRead;
      if (!Number.isSafeInteger(n) || n < 0 || n > want) throw refused();
      if (n === 0) break;
      chunks.push(buf.subarray(0, n));
      used += n;
    }
    if (used > MAX_UPLOAD_BYTES) throw refused();
    return Buffer.concat(chunks, used);
  } catch (e) {
    if (signal?.aborted) throw abortReason(signal);
    throw refused();
  } finally {
    if (handle !== undefined) {
      try {
        await fs.close(handle);
      } catch {
        /* a close that fails leaves nothing to do */
      }
    }
  }
}

function httpUrl(v) {
  if (typeof v !== "string" || v.length > 2000 || /\s/.test(v)) return undefined;
  try {
    const u = new URL(v);
    return u.protocol === "https:" || u.protocol === "http:" ? v : undefined;
  } catch {
    return undefined;
  }
}

function mapAsset(l) {
  if (!l || typeof l !== "object" || !Number.isSafeInteger(l.id) || l.id < 1 || typeof l.name !== "string" || l.name === "") throw badAnswer();
  const url = httpUrl(l.url);
  return { id: String(l.id), name: l.name, ...(url ? { url } : {}) };
}

/** A GitLab release in the platform shape; a shape GitLab should not give is an error. */
export function mapRelease(r) {
  if (!r || typeof r !== "object" || typeof r.tag_name !== "string" || r.tag_name === "") throw badAnswer();
  if (r.upcoming_release !== undefined && typeof r.upcoming_release !== "boolean") throw badAnswer();
  if (r.description !== undefined && r.description !== null && typeof r.description !== "string") throw badAnswer();
  const links = r.assets?.links ?? [];
  if (!Array.isArray(links)) throw badAnswer();
  const url = httpUrl(r._links?.self);
  const createdAt = isoDate(r.created_at);
  return {
    id: r.tag_name,
    tag: r.tag_name,
    draft: r.upcoming_release === true,
    prerelease: false,
    body: r.description ?? "",
    ...(url ? { url } : {}),
    ...(createdAt ? { createdAt } : {}),
    assets: links.map(mapAsset),
  };
}

const tagOfCommit = (t) => {
  const commit = t?.commit?.id;
  if (!t || typeof t !== "object" || typeof t.name !== "string" || typeof commit !== "string" || !COMMIT.test(commit)) throw badAnswer();
  return { name: t.name, commit };
};

/** `client`: from createGitlabClient. `fs` is for tests. Returns the eleven functions of the releases group. */
export function createGitlabReleases(client, fs = defaultFs) {
  const repoPath = (repo) => {
    if (!validProject(repo)) throw new Error("the repository is not a GitLab project path");
    return projectPath(repo);
  };
  const nonEmpty = (v, what) => {
    // `.` and `..` are path segments that would climb to another API path (a DELETE of `..` would hit the project itself)
    if (typeof v !== "string" || v === "" || v === "." || v === "..") throw new Error(`the ${what} is not valid`);
    return v;
  };
  const releasePath = (repo, id) => `${repoPath(repo)}/releases/${encodeURIComponent(nonEmpty(id, "release id"))}`;
  const missing = (e) => e?.status === 404;

  async function readRelease(api, repo, id) {
    try {
      return mapRelease(await api.read(releasePath(repo, id)));
    } catch (e) {
      if (missing(e)) return null;
      throw e;
    }
  }

  async function all(api, repo) {
    const { list } = await api.pages(`${repoPath(repo)}/releases?order_by=released_at&sort=desc`, MAX_RELEASES + 1);
    if (list.length > MAX_RELEASES) throw new Error("GitLab has too many releases");
    return list;
  }

  async function list(repo, signal) {
    return (await all(client.begin(signal), repo)).map(mapRelease);
  }

  async function get(repo, id, signal) {
    return readRelease(client.begin(signal), repo, id);
  }

  async function latest(repo, signal) {
    let best;
    let bestAt = Number.NEGATIVE_INFINITY;
    for (const r of await all(client.begin(signal), repo)) {
      const mapped = mapRelease(r);
      if (mapped.draft) continue;
      const at = typeof r.released_at === "string" ? Date.parse(r.released_at) : Number.NaN;
      const when = Number.isNaN(at) ? Number.NEGATIVE_INFINITY : at;
      if (best === undefined || when > bestAt) {
        best = mapped;
        bestAt = when;
      }
    }
    return best ?? null;
  }

  async function createDraft(repo, release, signal) {
    // GitLab has no pre-release: nothing is sent
    if (release.prerelease) throw new Error("GitLab has no pre-releases");
    const base = repoPath(repo);
    const tag = nonEmpty(release.tag, "tag");
    const api = client.begin(signal);
    let ref = release.commit;
    if (ref === undefined) {
      const project = await api.read(base);
      ref = project?.default_branch;
      if (typeof ref !== "string" || ref === "") throw badAnswer();
    }
    return mapRelease(await api.write("POST", `${base}/releases`, { tag_name: tag, ref, description: release.body, released_at: DRAFT_RELEASED_AT }));
  }

  async function updateNotes(repo, id, body, signal) {
    await client.begin(signal).write("PUT", releasePath(repo, id), { description: body });
  }

  async function publish(repo, id, signal) {
    const api = client.begin(signal);
    const found = await readRelease(api, repo, id);
    if (!found) throw new Error("GitLab has no such release");
    if (!found.draft) return found;
    return mapRelease(await api.write("PUT", releasePath(repo, id), { released_at: new Date().toISOString() }));
  }

  async function remove(repo, id, signal) {
    try {
      await client.begin(signal).write("DELETE", releasePath(repo, id));
    } catch (e) {
      if (!missing(e)) throw e;
    }
  }

  async function uploadAsset(repo, id, file, signal) {
    const base = releasePath(repo, id);
    const tag = nonEmpty(id, "release id");
    const bytes = await readUpload(file.file, fs, signal);
    const content = contentName(file.name, bytes);
    const api = client.begin(signal);
    const found = await readRelease(api, repo, id);
    if (!found) throw new Error("GitLab has no such release");
    if (found.assets.some((a) => a.name === file.name)) throw new Error("the release has a file of that name already");
    // the path holds the hash of the name and the bytes: another upload never overwrites these bytes, and a rerun writes the same ones
    const pkg = `${repoPath(repo)}/packages/generic/${PACKAGE_NAME}/${packageVersion(tag)}/${content}`;
    await api.upload(pkg, bytes);
    const link = await api.write("POST", `${base}/assets/links`, { name: file.name, url: `${client.origin}/api/v4${pkg}`, link_type: "package" });
    const asset = mapAsset(link);
    if (asset.name !== file.name) throw badAnswer();
    return { ...asset, size: bytes.length };
  }

  async function removeAsset(repo, id, assetId, signal) {
    if (typeof assetId !== "string" || !/^[1-9]\d{0,14}$/.test(assetId)) throw new Error("the asset id is not valid");
    try {
      await client.begin(signal).write("DELETE", `${releasePath(repo, id)}/assets/links/${assetId}`);
    } catch (e) {
      if (!missing(e)) throw e;
    }
  }

  async function tagRef(repo, name, signal) {
    try {
      return tagOfCommit(await client.begin(signal).read(`${repoPath(repo)}/repository/tags/${encodeURIComponent(nonEmpty(name, "tag"))}`));
    } catch (e) {
      if (missing(e)) return null;
      throw e;
    }
  }

  async function createTag(repo, tag, signal) {
    const made = await client.begin(signal).write("POST", `${repoPath(repo)}/repository/tags`, { tag_name: nonEmpty(tag.name, "tag"), ref: tag.commit, message: tag.message });
    return tagOfCommit(made);
  }

  return { list, get, latest, createDraft, updateNotes, publish, remove, uploadAsset, removeAsset, tagRef, createTag };
}
