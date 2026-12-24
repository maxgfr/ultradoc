import { existsSync, readdirSync, rmdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { cacheRoot } from "./config.js";
import { headCommit, holdsWork, isOwnClone, KEPT_DIR, targetRepo } from "./clone.js";
import { PAGES_DIR } from "./sources/page-cache.js";
import { MODELS_DIR } from "./index/semantic/model.js";

// Where the engine stages a clone before moving it into place. What an
// interrupted clone left there is not a repo either.
const STAGING_DIR = ".partial";

// What ultradoc writes in each of its folders: files named after the address of a
// page, one model file, and clones being made, each a folder named after its slug,
// the process and four random bytes.
const OWN_ENTRIES: Record<string, { name: RegExp; folder?: boolean }> = {
  [PAGES_DIR]: { name: /^https?_.*\.v\d+-[a-z-]+\.txt$/i },
  [MODELS_DIR]: { name: /^model\.json$/ },
  [STAGING_DIR]: { name: /-\d+-[0-9a-f]{8}$/, folder: true },
};

export interface CacheRepo {
  slug: string;
  dir: string;
  bytes: number;
  commit?: string;
}

export interface CacheStatus {
  root: string;
  repos: CacheRepo[];
  totalBytes: number;
  // The URL-keyed fetched-page cache (sources/page-cache.ts). It is not a repo,
  // so it is reported separately — but `clean --all` does clear it, otherwise
  // extracted pages would only ever expire on their 168 h TTL.
  pagesBytes: number;
  // The downloaded static embedding model (index/semantic/model.ts). Also not a
  // repo — it used to be listed as one, which made `status` claim a phantom
  // repo named "models" and hid the fact that `clean --all` throws away a
  // ~20 MB checksum-verified download that `semantic pull` must re-fetch.
  modelsBytes: number;
  // Folders moved away because they sat where a clone had to go and were not
  // one (clone.ts). They may hold the user's own files: never cleaned.
  keptBytes: number;
  // Folders in the cache root that ultradoc cannot tell it made. The root can be
  // any folder the user pointed ULTRADOC_CACHE_DIR at.
  foreign: string[];
}

// Recursive on-disk size of a directory (best-effort; unreadable entries skip).
function dirSize(dir: string): number {
  let total = 0;
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return 0;
  }
  for (const name of entries) {
    const p = join(dir, name);
    let st: ReturnType<typeof statSync>;
    try {
      st = statSync(p);
    } catch {
      continue;
    }
    if (st.isDirectory()) total += dirSize(p);
    else total += st.size;
  }
  return total;
}

// Inspect the persistent cache: every cloned repo slug, its on-disk size and
// (when it's a git checkout) its HEAD commit.
export function cacheStatus(): CacheStatus {
  const root = cacheRoot();
  const repos: CacheRepo[] = [];
  const foreign: string[] = [];
  let slugs: string[] = [];
  try {
    slugs = readdirSync(root).filter((n) => {
      try {
        return statSync(join(root, n)).isDirectory();
      } catch {
        return false;
      }
    });
  } catch {
    /* no cache yet */
  }
  for (const slug of slugs) {
    // Shared cache dirs that are not repos: the materialized docker files and
    // the URL-keyed fetched-page cache (sources/page-cache.ts).
    if (slug === "compose" || slug === PAGES_DIR || slug === MODELS_DIR || slug === STAGING_DIR || slug === KEPT_DIR) continue;
    const dir = join(root, slug);
    if (!isOwnClone(dir)) {
      foreign.push(slug);
      continue;
    }
    repos.push({ slug, dir, bytes: dirSize(dir), commit: headCommit(dir) });
  }
  repos.sort((a, b) => b.bytes - a.bytes);
  return {
    root,
    repos,
    totalBytes: repos.reduce((s, r) => s + r.bytes, 0),
    pagesBytes: dirSize(join(root, PAGES_DIR)),
    modelsBytes: dirSize(join(root, MODELS_DIR)),
    keptBytes: dirSize(join(root, KEPT_DIR)),
    foreign,
  };
}

const withWork = (slug: string): string => `${slug} (it holds files, edits or commits of its own, or git cannot tell)`;

// Clear cached clones/indexes. `all` wipes every repo (keeps the root dir);
// `repo` resolves one repo identifier to its slug and removes just that one.
// Only a clone ultradoc made is removed; `kept` names what was left in place.
export function cleanRepoCache(opts: { all?: boolean; repo?: string }): { removed: string[]; kept: string[] } {
  const root = cacheRoot();
  const removed: string[] = [];
  if (opts.all) {
    const { repos, foreign } = cacheStatus();
    for (const r of repos) {
      if (holdsWork(r.dir)) {
        foreign.push(withWork(r.slug));
        continue;
      }
      try {
        rmSync(r.dir, { recursive: true, force: true });
        removed.push(r.slug);
      } catch {
        /* skip */
      }
    }
    // None of these is a repo, so no per-repo removal above reaches them.
    // The page cache would otherwise survive its whole 168 h TTL (including
    // entries from an extractor since turned off); the model directory used to
    // be swept only because `status` mistook it for a repo. `--all` means all,
    // so they all go — but they are named in `removed` so the caller can say that
    // the ~20 MB model will be re-downloaded on the next `semantic pull`.
    for (const extra of [PAGES_DIR, MODELS_DIR, STAGING_DIR]) {
      const dir = join(root, extra);
      if (!existsSync(dir)) continue;
      // "models" and "pages" are ordinary names: only what ultradoc writes there
      // is removed, and the folder when nothing else is in it.
      const own = OWN_ENTRIES[extra]!;
      try {
        for (const entry of readdirSync(dir, { withFileTypes: true }))
          if (own.name.test(entry.name) && entry.isDirectory() === !!own.folder) rmSync(join(dir, entry.name), { recursive: true });
        if (!readdirSync(dir).length) rmdirSync(dir);
        else foreign.push(extra);
        if (!existsSync(dir)) removed.push(extra);
      } catch {
        /* skip */
      }
    }
    return { removed, kept: foreign };
  }
  if (opts.repo) {
    const slug = targetRepo(opts.repo).slug;
    const dir = join(root, slug);
    if (existsSync(dir)) {
      if (!isOwnClone(dir)) return { removed, kept: [slug] };
      if (holdsWork(dir)) return { removed, kept: [withWork(slug)] };
      rmSync(dir, { recursive: true, force: true });
      removed.push(slug);
    }
  }
  return { removed, kept: [] };
}

export function formatCacheStatus(s: CacheStatus): string {
  const mb = (b: number) => (b / (1024 * 1024)).toFixed(1) + " MB";
  const lines: string[] = [`ultradoc cache: ${s.root}`, `  ${s.repos.length} repo(s) · ${mb(s.totalBytes)} total`];
  for (const r of s.repos.slice(0, 20)) {
    lines.push(`  ${r.slug}  ${mb(r.bytes)}${r.commit ? ` @ ${r.commit.slice(0, 8)}` : ""}`);
  }
  if (s.repos.length > 20) lines.push(`  … +${s.repos.length - 20} more`);
  if (s.pagesBytes > 0) lines.push(`  ${PAGES_DIR}/  ${mb(s.pagesBytes)} (fetched web pages; cleared by \`cache clean --all\`)`);
  if (s.modelsBytes > 0) {
    lines.push(`  ${MODELS_DIR}/  ${mb(s.modelsBytes)} (static embedding model; \`cache clean --all\` drops it, \`semantic pull\` re-downloads)`);
  }
  if (s.keptBytes > 0) lines.push(`  ${KEPT_DIR}/  ${mb(s.keptBytes)} (folders found where a clone had to go; yours to read and delete)`);
  if (s.foreign.length) lines.push(`  not made by ultradoc, left alone: ${s.foreign.join(", ")}`);
  return lines.join("\n");
}
