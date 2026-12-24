import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import type { RepoRef } from "./types.js";
import { CACHE_DIR_NAME, cacheRoot } from "./config.js";
import { ensureClone as engineEnsureClone, repoCacheRoot, resolveRepo, sh } from "./engine.js";

// Naming a repository, and getting a working tree for it — the vendored engine's.
//
// `resolveRepo`, `headCommit` and `originUrl` went with v1.13. The other four
// went with v1.14.0, each against something the engine gained rather than by
// accepting a regression:
//
//   - `ensureClone` keyed clones under THIS repo's persistent cache dir, and the
//     engine keyed them under its own. The engine now takes the directory from
//     the brand (`repoDir` in src/engine.ts), so adopting moves nothing.
//   - `ensureHistoryDepth` here knew something the engine's did not: `ensureClone`
//     clones `--filter=blob:none`, so unshallowing alone leaves a repository with
//     a full commit graph and no blob CONTENT, where every pickaxe comparison
//     triggers a per-blob promisor fetch. That logic was moved UP into the engine
//     rather than lost, and it is async there — see historySource, which awaits it.
//   - `sameCommit` here tolerated an ABBREVIATION and the engine's did not. Same
//     answer: the tolerance moved into the engine, with a 7-character floor this
//     copy lacked, so a one-character "SHA" can no longer match every commit.
export { ensureHistoryDepth, headCommit, originUrl, resolveRepo, sameCommit, repoCacheRoot as cacheRoot } from "./engine.js";

// The pre-1.8 location was always /tmp/ultradoc/<slug>. Best-effort one-time
// migration so an existing clone isn't re-fetched after the cache moved; a
// cross-device rename just fails silently and the repo re-clones.
function migrateLegacyClone(dir: string, slug: string): void {
  if (existsSync(dir)) return;
  const legacy = join(tmpdir(), "ultradoc", slug);
  if (legacy === dir || !existsSync(join(legacy, ".git"))) return;
  try {
    mkdirSync(cacheRoot(), { recursive: true });
    renameSync(legacy, dir);
  } catch {
    /* cross-device or perms — the repo will just re-clone */
  }
}

// --------------------------------------------------------------------------
// Credentials in a repository URL
// --------------------------------------------------------------------------

// Everything between the scheme and the last `@` of the authority: a password
// may itself hold an unescaped `@`.
const USERINFO = /\b([a-z][a-z0-9+.-]*:\/\/)([^/?#\s"'`]*)@/gi;

/** `text` with the user and password of every URL in it dropped. */
export function withoutUserinfo(text: string): string {
  return text.replace(USERINFO, "$1");
}

/**
 * Refuse a page URL with a user or password in it. The URL is the page's
 * citation: it is printed, stored in the dossier and given to the extractor.
 */
export function refuseUserinfo(option: string, url: string | undefined): void {
  if (url && withoutUserinfo(url) !== url) throw new Error(`${option} must not hold a user or password: the URL of a page is kept in the dossier`);
}

/**
 * The repository `raw` names, with the credentials of its URL taken out.
 *
 * The ref travels into git's arguments, meta.json, EVIDENCE.md, the drill plan
 * and every printed result, so a password must not be in it. Git still gets it,
 * through its environment.
 */
export function targetRepo(raw: string): RepoRef {
  const url = /^(https?|ssh):\/\/([^/?#\s]*)@/i.exec(raw.trim());
  if (!url) return resolveRepo(raw);
  const [user = "", ...rest] = url[2]!.split(":");
  const password = rest.length ? rest.join(":") : undefined;
  if (url[1]!.toLowerCase() === "ssh") {
    // The user of an ssh URL is an address, not a secret.
    return resolveRepo(raw.trim().replace(url[0], `ssh://${user}@`));
  }
  const ref = resolveRepo(withoutUserinfo(raw.trim()));
  if (ref.cloneUrl) {
    if (password === undefined) gitEnvConfig(`credential.${ref.cloneUrl}.username`, decoded(user));
    else {
      const basic = Buffer.from(`${decoded(user)}:${decoded(password)}`).toString("base64");
      gitEnvConfig(`http.${ref.cloneUrl}.extraHeader`, `Authorization: Basic ${basic}`);
      // A refused password must fail, not wait at a prompt nobody sees.
      process.env.GIT_TERMINAL_PROMPT ??= "0";
    }
  }
  return ref;
}

function decoded(part: string): string {
  try {
    return decodeURIComponent(part);
  } catch {
    return part;
  }
}

/** Set one git option for the git processes this one starts, without an argument or a file. */
function gitEnvConfig(key: string, value: string): void {
  const count = Number(process.env.GIT_CONFIG_COUNT) || 0;
  let at = 0;
  while (at < count && process.env[`GIT_CONFIG_KEY_${at}`] !== key) at++;
  process.env[`GIT_CONFIG_KEY_${at}`] = key;
  process.env[`GIT_CONFIG_VALUE_${at}`] = value;
  if (at === count) process.env.GIT_CONFIG_COUNT = String(count + 1);
}

/** Clones made before credentials were kept out of the URL have them in `.git/config`. */
function scrubOrigin(dir: string): void {
  try {
    const url = /^\s*url\s*=\s*(https?:\/\/[^/\s]*@\S+)\s*$/im.exec(readFileSync(join(dir, ".git", "config"), "utf8"))?.[1];
    if (url) sh("git", ["-C", dir, "remote", "set-url", "origin", withoutUserinfo(url)], { timeoutMs: 10_000 });
  } catch {
    /* no config to read: nothing to take out */
  }
}

// --------------------------------------------------------------------------
// A cache folder that is not a clone
// --------------------------------------------------------------------------

/** Under the cache root: what was found where a clone had to go. Never deleted by ultradoc. */
export const KEPT_DIR = ".kept";

/**
 * Move away every folder that sits where a clone of `slug` goes and is not one.
 *
 * Runs and answers are kept inside the clone folder, and the engine replaces
 * that folder whole when its `.git` is gone: a damaged clone took the answers
 * with it. Which branch folder the engine will pick is its own business, so all
 * of this repository's are moved, and `putBack` returns those it did not use.
 */
function setAside(slug: string): { from: string; to: string }[] {
  const root = repoCacheRoot();
  let names: string[];
  try {
    names = readdirSync(root);
  } catch {
    return [];
  }
  const moved: { from: string; to: string }[] = [];
  for (const name of names) {
    if (name !== slug && !name.startsWith(`${slug}@`)) continue;
    const from = join(root, name);
    if (existsSync(join(from, ".git"))) continue;
    const to = join(root, KEPT_DIR, `${name}-${Date.now()}-${process.pid}`);
    mkdirSync(join(root, KEPT_DIR), { recursive: true });
    try {
      renameSync(from, to);
      moved.push({ from, to });
    } catch (e) {
      // Another process moved it first.
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    }
  }
  return moved;
}

/** Return what `setAside` moved: whole where no clone took its place, else ultradoc's own folder. */
function putBack(moved: { from: string; to: string }[]): void {
  for (const { from, to } of moved) {
    if (!existsSync(from)) {
      renameSync(to, from);
      continue;
    }
    const data = join(to, CACHE_DIR_NAME);
    // The index describes the lost tree, and is rebuilt from the new one.
    rmSync(join(data, "index.json"), { force: true });
    if (existsSync(data)) moveInto(data, join(from, CACHE_DIR_NAME));
    try {
      rmdirSync(to);
    } catch {
      process.stderr.write(`ultradoc: ${from} was not a git clone; what it held is kept in ${to}\n`);
    }
  }
}

/** Move `src` to `dest`, entry by entry where both exist. What `dest` already holds stays, and so does its rival in `src`. */
function moveInto(src: string, dest: string): void {
  if (!existsSync(dest)) {
    renameSync(src, dest);
    return;
  }
  if (!statSync(src).isDirectory() || !statSync(dest).isDirectory()) return;
  for (const name of readdirSync(src)) moveInto(join(src, name), join(dest, name));
  if (!readdirSync(src).length) rmdirSync(src);
}

/**
 * Whether ultradoc cloned the cache folder `dir`: it is a git clone, and its
 * origin (or the index built for it) names the repository the folder is for.
 * The cache root can be any folder the user points it at.
 */
export function isOwnClone(dir: string): boolean {
  if (!existsSync(join(dir, ".git"))) return false;
  const name = basename(dir);
  const slug = name.replace(/@[^@]*$/, "");
  const matches = (s: unknown) => typeof s === "string" && !s.startsWith("local-") && (s === slug || s === name);
  try {
    const config = readFileSync(join(dir, ".git", "config"), "utf8");
    const url = /\[remote "origin"\][^[]*?^\s*url\s*=\s*(\S+)\s*$/im.exec(config)?.[1];
    if (url && matches(resolveRepo(withoutUserinfo(url), { local: false }).slug)) return true;
    return matches(JSON.parse(readFileSync(join(dir, CACHE_DIR_NAME, "index.json"), "utf8")).slug);
  } catch {
    return false;
  }
}

/**
 * Whether the clone `dir` holds files, edits or commits that ultradoc did not
 * make: it writes in its own folder only, and never commits. A checkout of the user's can carry the name and
 * the origin of a clone, and nothing else tells them apart. Where git cannot
 * say (it is not installed, it ran out of time), that counts as work.
 */
export function holdsWork(dir: string): boolean {
  const own = [`--git-dir=${join(dir, ".git")}`, `--work-tree=${dir}`];
  const status = sh("git", [...own, "status", "--porcelain", "--", dir, `:(exclude)${join(dir, CACHE_DIR_NAME)}`], { timeoutMs: 60_000 });
  // Without a HEAD there is no repository for git to read.
  if (!status.ok) return existsSync(join(dir, ".git", "HEAD"));
  return status.stdout.trim() !== "" || holdsCommits(dir);
}

/** Whether `dir` has a commit, on any branch or in the stash, that no fetch brought there. */
function holdsCommits(dir: string): boolean {
  const git = join(dir, ".git");
  // A refresh moves the clone to FETCH_HEAD and leaves the remote's branch where
  // it was; the clone of a tag has no such branch, only the log of the clone.
  const cloned = existsSync(join(git, "logs", "HEAD")) && /^\S+ (\S+) .*\tclone:/.exec(readFileSync(join(git, "logs", "HEAD"), "utf8"))?.[1];
  // A fetch that failed leaves an empty FETCH_HEAD, which names no commit.
  const head = statSync(join(git, "FETCH_HEAD"), { throwIfNoEntry: false });
  const fetched = [...(head?.size ? ["FETCH_HEAD"] : []), ...(cloned ? [cloned] : [])];
  const mine = ["HEAD", "--branches", ...(existsSync(join(git, "refs", "stash")) ? ["refs/stash"] : [])];
  const r = sh("git", [`--git-dir=${git}`, "rev-list", "--max-count=1", ...mine, "--not", "--remotes", ...fetched, "--"], { timeoutMs: 60_000 });
  return !r.ok || r.stdout.trim() !== "";
}

/**
 * A working tree for `ref`, cloned if needed, returned as an absolute path.
 *
 * A thin wrapper rather than a re-export, and named for what it adds: the
 * one-time move of a pre-1.8 clone out of /tmp, and the two guards above.
 * Everything else — the shallow
 * blobless clone, the retry without the partial-clone filter, the labelled
 * two-attempt error, the missing-git message — is the engine's.
 *
 * ASYNC, which the copy this replaced was not. That is a real change and it
 * ripples: `buildContext` and its callers are async now. It is also the right
 * way round — a synchronous `git clone` freezes the event loop for the whole
 * transfer, which is the difference between three clones taking as long as the
 * slowest and taking as long as all of them put together.
 */
export async function ensureRepoClone(ref: RepoRef, opts: { refresh?: boolean; branch?: string } = {}): Promise<string> {
  if (ref.isLocal) return engineEnsureClone(ref, opts);
  migrateLegacyClone(join(cacheRoot(), ref.slug), ref.slug);
  const moved = setAside(ref.slug);
  try {
    const dir = await engineEnsureClone(ref, opts);
    scrubOrigin(dir);
    return dir;
  } finally {
    putBack(moved);
  }
}
