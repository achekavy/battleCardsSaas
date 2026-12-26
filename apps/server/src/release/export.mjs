import { lstat, mkdir, mkdtemp, realpath, rename, rm, rmdir, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve, sep, basename, isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import { checkCardFormat } from "../verify/format.mjs";
import { readRelease } from "./read.mjs";

const root = fileURLToPath(new URL("../../../../", import.meta.url));
const slug = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u;
const sameFile = (a, b) => a.dev === b.dev && a.ino === b.ino;
const inside = (parent, path) => {
  const rel = relative(parent, path);
  return rel === "" || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`));
};
const error = (code) => Object.assign(new Error(code), { code });

async function checkedParent(directory) {
  if (await realpath(directory) !== directory) throw error("export_symlink");
  const info = await lstat(directory);
  if (!info.isDirectory() || info.isSymbolicLink()) throw error("export_parent_unavailable");
  return info;
}

const json = (value) => `${JSON.stringify(value, null, 2)}\n`;
const put = (path, text) => writeFile(path, text, { encoding: "utf8", mode: 0o600, flag: "wx" });

export async function exportRelease(pool, workspaceId, destination, { now, beforePublish } = {}) {
  if (typeof destination !== "string" || !destination.trim() || destination.split(sep).includes("..")) {
    throw error("export_bad_path");
  }
  const target = resolve(destination);
  const repo = await realpath(root);
  const parent = dirname(target);
  if (inside(repo, target)) throw error("export_inside_repository");
  const parentInfo = await checkedParent(parent);
  const release = await readRelease(pool, workspaceId, { now });
  if (!release.brief) throw error("export_brief_unavailable");
  const stage = await mkdtemp(join(parent, ".pair-export-"));
  const stageIdentity = await lstat(stage);
  let reservation;
  try {
    await put(join(stage, "brief.md"), release.brief);
    const status = [];
    for (const pair of release.competitors) {
      const { key, cards, document, state, reason } = pair;
      if (!slug.test(key) || checkCardFormat(key, cards).formatErrors.length) throw error("export_invalid_pair");
      const folder = join(stage, key);
      await mkdir(folder, { mode: 0o700 });
      await put(join(folder, `${key}.json`), json(cards));
      if (document) await put(join(folder, `${key}.md`), document);
      status.push({ key, state, document: Boolean(document), ...(reason && { reason }) });
    }
    await put(join(stage, "status.json"), json({ n: release.n, competitors: status }));
    await beforePublish?.();
    if (!sameFile(parentInfo, await checkedParent(parent)) || !sameFile(stageIdentity, await lstat(stage))
        || await realpath(stage) !== stage) throw error("export_path_changed");
    await mkdir(target, { mode: 0o700 });
    reservation = await lstat(target);
    if (!sameFile(parentInfo, await checkedParent(parent))
        || !sameFile(reservation, await lstat(target))
        || basename(stage) === basename(target)) throw error("export_path_changed");
    await rename(stage, target);
    return { directory: target, releaseN: release.n, competitors: status.length };
  } catch (failure) {
    if (reservation && sameFile(reservation, await lstat(target).catch(() => ({})))) await rmdir(target).catch(() => {});
    const stageInfo = await lstat(stage).catch(() => null);
    if (stageInfo?.isDirectory() && sameFile(stageIdentity, stageInfo)
        && await realpath(stage).catch(() => "") === stage) await rm(stage, { recursive: true });
    throw failure;
  }
}
