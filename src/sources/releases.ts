import { join } from "node:path";
import type { RunContext, SourceResult, EvidenceItem } from "../types.js";
import { readText } from "../walk.js";
import { keywords as extractKeywords, sh, have, topicWords } from "../util.js";
import { httpGet } from "./fetch.js";
import { failedWith, ghAuthHeaders, ghHostArgs, githubApi } from "../providers/shared.js";
import { LIMITS } from "../config.js";
import { fileUrl } from "../source-url.js";

type RawItem = Omit<EvidenceItem, "id">;

// The `release` source: when was something added/changed/removed, per version.
// Two halves: the repo's own CHANGELOG (offline, always available) and the
// host's releases API (GitHub only, keyless) — release notes often say more
// than the changelog.

const CHANGELOG_RE = /(^|\/)(changelog|changes|history|news|releases?)(\.[a-z0-9]+)?$/i;
// A version section heading: "## [1.2.0] - 2024-01-01", "### v5.2", "1.4.0 / 2023-06-01" …
const VERSION_HEADING_RE = /^(#{1,4}\s*\[?v?\d+\.\d+|v?\d+\.\d+(\.\d+)?\s*[/(—-])/;

// The same under a name, as in "## Rails 7.1.0 (October 05, 2023)", or as a line
// of its own above a rule, as reStructuredText writes it.
const NAMED_HEADING_RE = /^#{1,4}\s*([a-z@][\w@/.-]*)\s+\[?v?\d+\.\d+/i;
const VERSION_LINE_RE = /^(?:([a-z@][\w@/.-]*)\s+)?\[?v?\d+\.\d+[\w.+-]*\]?\s*(?:[-–—(/:,|].*)?$/i;
const RULE_RE = /^([=\-~^*])\1{2,}\s*$/;
const UNRELEASED_RE = /^(#{1,4}\s*)?\[?unreleased(\]|\s*[-–—(:]|\s*#*\s*$)/i;

interface Section {
  file: string;
  version: string;
  start: number; // 1-based line
  lines: string[];
}

// The version a line opens the section of. `own` is the name the changelog puts
// before its versions: under "## Rails 7.1.0", "### Ruby 3.2" is a subject.
function versionAt(lines: string[], i: number, own: { name?: string }): string | undefined {
  const line = lines[i]!;
  const underlined = RULE_RE.test(lines[i + 1] ?? "");
  if (UNRELEASED_RE.test(line) && (underlined || line.startsWith("#"))) return "Unreleased";
  if (!VERSION_HEADING_RE.test(line)) {
    const named = NAMED_HEADING_RE.exec(line) ?? (underlined ? VERSION_LINE_RE.exec(line) : null);
    if (!named) return undefined;
    const name = named[1]?.toLowerCase() ?? "";
    if (name && name !== "version" && name !== "release" && name !== (own.name ??= name)) return undefined;
  }
  own.name ??= "";
  return /v?(\d+\.\d+[^\s\])/(—-]*(?:-[a-z][\w.-]*)?)/i.exec(line)?.[1] ?? line.trim().slice(0, 20);
}

// Exported for tests.
export function changelogSections(file: string, content: string): Section[] {
  const lines = content.split(/\r?\n/);
  const own: { name?: string } = {};
  const sections: Section[] = [];
  let cur: Section | undefined;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const version = versionAt(lines, i, own);
    if (version !== undefined) {
      if (cur) sections.push(cur);
      cur = { file, version, start: i + 1, lines: [line] };
    } else if (cur) {
      cur.lines.push(line);
    }
  }
  if (cur) sections.push(cur);
  return sections;
}

function coverage(text: string, kws: string[]): number {
  const low = text.toLowerCase();
  let c = 0;
  for (const kw of kws) if (low.includes(kw)) c++;
  return c;
}

// Lines and characters of a version section worth quoting.
const EXCERPT_LINES = 30;
const EXCERPT_CHARS = 1200;

// The first line that answers the most of the question, a keyword counting for
// more the fewer lines have it. An item used to be quoted from its top, which
// for a major release is its links and breaking changes: it was selected for a
// line it did not show, and a claim citing it was supported by nothing.
function matchLine(lines: string[], kws: string[]): number {
  const low = lines.map((line) => line.toLowerCase());
  const weights = kws.map((kw) => ({ kw, weight: 1 / Math.max(1, low.filter((line) => line.includes(kw)).length) }));
  const scores = low.map((line) => weights.reduce((sum, { kw, weight }) => sum + (line.includes(kw) ? weight : 0), 0));
  return scores.indexOf(Math.max(...scores));
}

// The lines of a changelog section to quote, as offsets into it.
function matchWindow(lines: string[], kws: string[]): { from: number; to: number } {
  if (lines.length <= EXCERPT_LINES) return { from: 0, to: lines.length };
  const from = Math.min(Math.max(0, matchLine(lines, kws) - 5), lines.length - EXCERPT_LINES);
  return { from, to: from + EXCERPT_LINES };
}

// The part of a release's notes to quote. These are bounded in characters.
function matchExcerpt(body: string, kws: string[]): string {
  if (body.length <= EXCERPT_CHARS) return body;
  const lines = body.split("\n");
  let start = matchLine(lines, kws);
  // Context above the match, only as long as it leaves room for the match.
  for (let room = EXCERPT_CHARS / 4; start > 0 && lines[start - 1]!.length < room; start--) room -= lines[start - 1]!.length + 1;
  const text = lines.slice(start).join("\n");
  return `${start > 0 ? "…\n" : ""}${text.slice(0, EXCERPT_CHARS)}${text.length > EXCERPT_CHARS ? "…" : ""}`;
}

async function githubReleases(ctx: RunContext, kws: string[]): Promise<{ items: RawItem[]; notes: string[] }> {
  const ref = ctx.repoRef;
  const notes: string[] = [];
  if (!/github/i.test(ref.host) || !ref.owner || !ref.repo) {
    notes.push("Releases API: only GitHub is supported keylessly; used the changelog only.");
    return { items: [], notes };
  }

  let body: string | undefined;
  const perPage = LIMITS.releasesFetched;
  if (have("gh")) {
    const res = sh("gh", ["api", ...ghHostArgs(ref.host), `repos/${ref.owner}/${ref.repo}/releases?per_page=${perPage}`]);
    if (res.ok) body = res.stdout;
  }
  if (!body) {
    const r = await httpGet(`${githubApi(ref)}/repos/${ref.owner}/${ref.repo}/releases?per_page=${perPage}`, {
      accept: "application/vnd.github+json",
      headers: ghAuthHeaders(ref.host),
      retries: 2,
    });
    if (!r.ok) {
      notes.push(`GitHub releases API unavailable (${failedWith(r.status)}); used the changelog only.`);
      return { items: [], notes };
    }
    body = r.body;
  }

  let releases: any[];
  try {
    releases = JSON.parse(body);
  } catch {
    notes.push("GitHub releases API returned an unparseable response.");
    return { items: [], notes };
  }
  if (!Array.isArray(releases)) {
    notes.push("GitHub releases API answered without a list of releases; used the changelog only.");
    return { items: [], notes };
  }
  if (releases.length === 0) {
    notes.push("The repo has no GitHub releases; used the changelog only.");
    return { items: [], notes };
  }

  if (releases.length >= perPage) {
    notes.push(
      `Checked the ${perPage} most recent GitHub releases only — a feature added in an older release may be missed here (the changelog half still covers it). Raise ULTRADOC_MAX_RELEASES.`,
    );
  }
  const items = githubReleaseItems(releases, kws);
  if (items.length === 0) notes.push("No GitHub release notes matched the question's keywords.");
  return { items, notes };
}

// Exported for tests: map GitHub releases API JSON to evidence items, keeping
// only releases whose notes mention the question's keywords.
export function githubReleaseItems(releases: any[], kws: string[]): RawItem[] {
  const items: RawItem[] = [];
  for (const rel of releases ?? []) {
    const text = `${rel.name ?? ""}\n${rel.body ?? ""}`;
    const cov = coverage(text, kws);
    if (cov === 0) continue;
    const tag = String(rel.tag_name ?? rel.name ?? "");
    items.push({
      source: "release",
      title: `Release ${rel.name || tag}${rel.published_at ? ` (${String(rel.published_at).slice(0, 10)})` : ""}`,
      ref: `release:${tag}`,
      location: rel.html_url,
      score: cov * 3,
      snippet: matchExcerpt(
        String(rel.body ?? "(no release notes)")
          .replace(/\r/g, "")
          .trim(),
        kws,
      ),
      url: rel.html_url,
      meta: { tag, publishedAt: rel.published_at },
    });
  }
  return items;
}

export async function releasesSource(ctx: RunContext): Promise<SourceResult> {
  const notes: string[] = [];
  const kws = topicWords(extractKeywords(ctx.options.question)).map((k) => k.toLowerCase());
  const items: RawItem[] = [];

  // Offline half: version sections of the repo's own changelog(s).
  const changelogs = ctx.index.docFiles.filter(
    (rel) => CHANGELOG_RE.test(rel) && (!ctx.scopeDir || rel.startsWith(ctx.scopeDir + "/")) && !/(^|\/)(node_modules|vendor|fixtures?)\//i.test(rel),
  );
  for (const rel of changelogs) {
    const content = readText(join(ctx.repoDir, rel));
    if (!content) continue;
    const scored = changelogSections(rel, content)
      .map((s) => ({ s, cov: coverage(s.lines.join("\n"), kws) }))
      .filter((x) => x.cov > 0)
      .sort((a, b) => b.cov - a.cov);
    for (const { s, cov } of scored.slice(0, ctx.options.perSource)) {
      const { from, to } = matchWindow(s.lines, kws);
      const lines = { start: s.start + from, end: s.start + to - 1 };
      // The date sits on the heading, which the excerpt may no longer include.
      const date = /\d{4}-\d{2}-\d{2}/.exec(s.lines[0]!)?.[0];
      items.push({
        source: "release",
        title: `${rel} — version ${s.version}${date ? ` (${date})` : ""}`,
        ref: `release:${s.version}`,
        location: `${rel}:${lines.start}-${lines.end}`,
        score: cov * 3,
        snippet: s.lines.slice(from, to).join("\n"),
        url: fileUrl(ctx.repoRef, ctx.index.commit, rel, lines),
      });
    }
  }
  if (changelogs.length === 0) notes.push("No changelog file found in the repo.");
  else if (items.length === 0) notes.push("No changelog section matched the question's keywords.");

  // Network half: the host's release notes.
  if (!ctx.repoRef.isLocal) {
    const gh = await githubReleases(ctx, kws);
    items.push(...gh.items);
    notes.push(...gh.notes);
  } else {
    notes.push("Local checkout: only its changelog was read, not the release notes published on the host.");
  }

  return { source: "release", items, notes };
}
