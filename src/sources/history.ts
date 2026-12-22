import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { RunContext, SourceResult, EvidenceItem } from "../types.js";
import { sh, rankedKeywords, topicWords } from "../util.js";
import { ensureHistoryDepth } from "../clone.js";
import { commitUrl } from "../source-url.js";

type RawItem = Omit<EvidenceItem, "id">;

// The `history` source: when/why did this code change. Runs `git log -S`
// (pickaxe) on the local clone — zero network for local repos, one one-time
// deepen for remote shallow clones. Respects --package via the git pathspec.

interface Hit {
  full: string; // the whole sha, which is what the shallow file lists
  sha: string;
  date: string;
  author: string;
  subject: string;
  kws: Set<string>;
}

// camelCase / snake_case / dotted names are identifiers: -G (regex over the
// patch text) also catches moves and signature changes that -S's add/remove
// counting misses.
function looksLikeIdentifier(kw: string): boolean {
  return /[A-Z_.]/.test(kw.slice(1)) || /^[a-z]+[A-Z]/.test(kw);
}

// Newest matching commits read per keyword.
const NEWEST = 5;

// The commits a shallow clone was cut at. Git shows them adding the whole tree,
// so they match every pickaxe search and can date nothing.
function shallowBoundary(repoDir: string): Set<string> {
  const res = sh("git", ["-C", repoDir, "rev-parse", "--git-path", "shallow"], { timeoutMs: 10_000 });
  const file = resolve(repoDir, res.stdout.trim());
  if (!res.ok || !existsSync(file)) return new Set();
  return new Set(readFileSync(file, "utf8").split(/\s+/).filter(Boolean));
}

export async function historySource(ctx: RunContext): Promise<SourceResult> {
  const notes: string[] = [];
  // Async since webindex v1.14.0: undoing a blobless filter is a real fetch,
  // and the engine refuses to do that synchronously.
  const depth = await ensureHistoryDepth(ctx.repoDir);
  if (depth.note) notes.push(depth.note);
  // Nothing to walk: not a working tree, or no git at all. Either way the
  // pickaxe loop below would just fail once per keyword.
  if (!depth.ok && /not a git|not installed/i.test(depth.note ?? "")) {
    return { source: "history", items: [], notes };
  }

  const ranked = topicWords(rankedKeywords(ctx.options.question)).slice(0, 3);
  if (ranked.length === 0) {
    return { source: "history", items: [], notes: [...notes, "No keywords to search the history for."] };
  }

  const boundary = shallowBoundary(ctx.repoDir);
  const pathspec = ctx.scopeDir ? ["--", ctx.scopeDir] : [];
  const dropped = new Set<string>();
  // Commits whose patch touches `kw`, newest first; undefined when git failed.
  const touching = (kw: string, limit?: number): Omit<Hit, "kws">[] | undefined => {
    const pickaxe = looksLikeIdentifier(kw) ? `-G${kw}` : `-S${kw}`;
    const res = sh(
      "git",
      [
        "-C",
        ctx.repoDir,
        "log",
        pickaxe,
        "--format=%H%x09%h%x09%ad%x09%an%x09%s",
        "--date=short",
        ...(limit ? [`--max-count=${limit}`] : []),
        "--no-merges",
        ...pathspec,
      ],
      { timeoutMs: limit ? 120_000 : 60_000 },
    );
    if (!res.ok) return undefined;
    const rows: Omit<Hit, "kws">[] = [];
    for (const line of res.stdout.split("\n")) {
      const [full, sha, date, author, ...rest] = line.split("\t");
      if (!full || !sha || !date) continue;
      if (boundary.has(full)) dropped.add(sha);
      else rows.push({ full, sha, date, author: author ?? "?", subject: rest.join("\t") });
    }
    return rows;
  };

  const hits = new Map<string, Hit>();
  const record = (row: Omit<Hit, "kws">, kw: string): Hit => {
    const hit = hits.get(row.sha) ?? { ...row, kws: new Set<string>() };
    hit.kws.add(kw);
    hits.set(row.sha, hit);
    return hit;
  };
  const newest = new Map<string, Omit<Hit, "kws">[]>();
  for (const kw of ranked) {
    const rows = touching(kw, NEWEST);
    if (!rows) {
      notes.push(`git log pickaxe for "${kw}" failed or timed out.`);
      continue;
    }
    for (const row of rows) record(row, kw);
    if (rows.length) newest.set(kw, rows);
  }

  // The newest matches never contain the commit that INTRODUCED a name with any
  // life behind it, and nothing in the list says so: "when was X added" read
  // the last refactor as the answer. So the earliest match is fetched as well,
  // for the most specific keyword (the one fewest files mention), since that
  // walk reads the whole history.
  const filesWith = (kw: string) => {
    const res = sh("git", ["-C", ctx.repoDir, "grep", "-l", "-F", "-e", kw, ...pathspec], { timeoutMs: 30_000 });
    return res.stdout.split("\n").filter(Boolean).length;
  };
  const subject = [...newest.keys()].map((kw) => ({ kw, files: filesWith(kw) })).sort((a, b) => a.files - b.files)[0]?.kw;
  let earliest: Hit | undefined;
  if (subject) {
    const recent = newest.get(subject)!;
    const all = recent.length < NEWEST ? recent : touching(subject);
    if (all?.length) earliest = record(all[all.length - 1]!, subject);
    if (!all) notes.push(`The earliest commit touching "${subject}" could not be read in time; the commits below are the newest ones, not its introduction.`);
    else if (all.length > NEWEST) {
      notes.push(`History lists the ${NEWEST} newest commits per keyword plus the earliest one for "${subject}" (${all.length} commits touch it).`);
    }
  }
  if (dropped.size) {
    notes.push(`Left out ${[...dropped].join(", ")}: this clone is cut there, so git shows it adding every line and it dates nothing.`);
  }

  // Commits touched by more of the question's keywords rank first; recency
  // breaks ties (dates are ISO, so string compare works).
  const per = ctx.options.perSource;
  const top = [...hits.values()].sort((a, b) => b.kws.size - a.kws.size || b.date.localeCompare(a.date)).slice(0, per);
  if (earliest && !top.includes(earliest) && per > 1) top[top.length - 1] = earliest;

  const items: RawItem[] = [];
  for (const c of top) {
    const show = sh("git", ["-C", ctx.repoDir, "show", "--stat", "-s", "--format=%B", c.sha], {
      timeoutMs: 30_000,
    });
    const body = show.ok ? show.stdout.replace(/\r/g, "").trim().slice(0, 1200) : c.subject;
    const first = c === earliest ? ` · earliest commit in the available history that touches "${subject}"` : "";
    items.push({
      source: "history",
      title: `${c.sha} ${c.subject} (${c.date})${first}`,
      ref: `commit:${c.sha}`,
      location: c.sha,
      score: c.kws.size * 3,
      snippet: `${c.date} · ${c.author} · matched: ${[...c.kws].join(", ")}${first}\n\n${body}`,
      url: commitUrl(ctx.repoRef, c.sha),
      meta: { sha: c.sha, date: c.date, matchedKeywords: [...c.kws], ...(first ? { earliest: true } : {}) },
    });
  }

  if (items.length === 0) notes.push("No commit history matched the question's keywords.");
  return { source: "history", items, notes };
}
