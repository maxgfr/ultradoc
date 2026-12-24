import type { RepoRef } from "../types.js";
import { apiBase, forgeAuthHeaders } from "../engine.js";
import type { RawItem } from "./registry.js";

// An Enterprise server has its own API and its own accounts: what is asked about
// a repository of it must not go to github.com.
const onGithubCom = (host: string): boolean => /(^|\.)github\.com$/i.test(host);

export function githubApi(ref: RepoRef): string {
  return onGithubCom(ref.host) ? "https://api.github.com" : apiBase(ref, { kind: "github" });
}

/** What tells `gh api` which server to ask. */
export function ghHostArgs(host: string): string[] {
  return onGithubCom(host) ? [] : ["--hostname", host];
}

// Optional GitHub auth as a keyless-by-default enhancer: when GITHUB_TOKEN is
// set, send it on the public REST fallback so a run isn't capped at the ~10
// req/min unauthenticated search limit. Absent → no header, unchanged behavior.
// It is a token of github.com: another host gets it only when ULTRADOC_FORGE_HOSTS
// names that host.
export function ghAuthHeaders(host: string): Record<string, string> {
  if (!onGithubCom(host)) return forgeAuthHeaders("github", host);
  const token = process.env.GITHUB_TOKEN?.trim();
  return token ? { authorization: `Bearer ${token}` } : {};
}

// Optional GitLab auth (PRIVATE-TOKEN header) — same keyless-by-default idea.
export function gitlabAuthHeaders(): Record<string, string> {
  const token = process.env.GITLAB_TOKEN?.trim();
  return token ? { "private-token": token } : {};
}

// Re-rank issue/PR items by how many of the question's keywords each item
// mentions (title + body), breaking ties by the host's own relevance score.
export function rerank(items: RawItem[], ranked: string[]): RawItem[] {
  const terms = ranked.map((t) => t.toLowerCase());
  const coverage = (it: RawItem): number => {
    const hay = `${it.title} ${it.snippet}`.toLowerCase();
    let c = 0;
    for (const t of terms) if (hay.includes(t)) c++;
    return c;
  };
  return items
    .map((it) => ({ it, c: coverage(it), s: it.score }))
    .sort((a, b) => b.c - a.c || b.s - a.s)
    .map((x) => x.it);
}

// Dedupe attempt term-lists (so [a,b,c],[a,b],[a] don't repeat when there are
// fewer keywords) while preserving order.
export function uniqueAttempts(lists: string[][]): string[][] {
  const seen = new Set<string>();
  const out: string[][] = [];
  for (const l of lists) {
    const key = l.join(" ");
    if (l.length && !seen.has(key)) {
      seen.add(key);
      out.push(l);
    }
  }
  return out;
}

// The note that goes with a result set when one of its queries failed: what was
// found is still worth citing, but it is not all there was to find.
export function partialNotes(error: string | undefined): string[] {
  return error ? [`${error} These results are partial.`] : [];
}

// What a failed request says about itself. Status 0 is the engine's "nobody
// answered", which no login or token repairs.
export function failedWith(status: number): string {
  return status === 0 ? "no answer from the host: offline, or it is down" : `status ${status}`;
}

// Persist a rerank order as a descending score, so the dossier's score-based
// assembly keeps the on-topic order. Most hosts expose no relevance score, and
// GitHub's is 1 for every result: left as it is, the items were listed by the
// alphabetical order of their numbers.
export function withRankScores(items: RawItem[]): RawItem[] {
  return items.map((it, i) => ({ ...it, score: items.length - i }));
}
