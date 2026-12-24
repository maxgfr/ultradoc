import type { RepoRef } from "../types.js";
import { sh, have, rankedKeywords } from "../util.js";
import { httpGet } from "../sources/fetch.js";
import { failedWith, ghAuthHeaders, ghHostArgs, githubApi, partialNotes, rerank, uniqueAttempts, withRankScores } from "./shared.js";
import type { Provider, RawItem, IssueKind } from "./registry.js";

// Re-exported for tests and for discussions.ts, which share the coverage rerank.
export { rerank } from "./shared.js";

// One page of GitHub's search answer. It gives up on a slow query and says so in
// `incomplete_results`, with whatever it had by then: often nothing, which read
// as "no issue matches".
function readPage(body: string, kind: IssueKind): { items: RawItem[]; error?: string } {
  const page = JSON.parse(body);
  // An answer with no list is a refusal, not an empty result.
  if (!Array.isArray(page?.items)) throw new Error("no items");
  const items = toItems(page.items, kind);
  return page.incomplete_results ? { items, error: `GitHub ${kind} search timed out on GitHub's side before it finished.` } : { items };
}

function toItems(raw: any[], kind: IssueKind): RawItem[] {
  return (raw ?? []).map((it) => {
    const body = String(it.body ?? "")
      .replace(/\r/g, "")
      .trim()
      .slice(0, 1200);
    const labels = (it.labels ?? [])
      .map((l: any) => (typeof l === "string" ? l : l.name))
      .filter(Boolean)
      .join(", ");
    // GitHub calls a merged PR "closed", which is also what it calls a rejected
    // one: "was this change accepted?" had the same evidence either way.
    const state = it.pull_request?.merged_at ? "merged" : it.draft && it.state === "open" ? "draft" : it.state;
    return {
      source: kind,
      title: `#${it.number} ${it.title} [${state}]`,
      ref: `${kind}#${it.number}`,
      location: it.html_url,
      score: Number(it.score ?? 0),
      snippet:
        `state: ${state}` +
        (labels ? ` · labels: ${labels}` : "") +
        ` · comments: ${it.comments ?? 0} · updated: ${it.updated_at ?? "?"}\n\n` +
        (body || "(no description)"),
      url: it.html_url,
      meta: { number: it.number, state, isPR: !!it.pull_request },
    };
  });
}

// Run a single GitHub search/issues query for the given terms. Prefers the `gh`
// CLI (keyless, authenticated, higher rate limit); falls back to public REST
// (with GITHUB_TOKEN when set). `stop` tells the caller that the next query
// would fail the same way: the quota is gone, or nobody answers.
async function query(ref: RepoRef, terms: string[], kind: IssueKind, perSource: number): Promise<{ items: RawItem[]; error?: string; stop?: boolean }> {
  const q = `repo:${ref.owner}/${ref.repo} type:${kind} ${terms.join(" ")}`.trim();

  if (have("gh")) {
    const res = sh("gh", [
      "api",
      ...ghHostArgs(ref.host),
      "-X",
      "GET",
      "search/issues",
      "-f",
      `q=${q}`,
      "-f",
      `per_page=${perSource}`,
      "-f",
      "sort=updated",
      "-f",
      "order=desc",
    ]);
    if (res.ok) {
      try {
        return readPage(res.stdout, kind);
      } catch {
        /* fall through to REST */
      }
    }
  }

  const url = `${githubApi(ref)}/search/issues?q=${encodeURIComponent(q)}` + `&per_page=${perSource}&sort=updated&order=desc`;
  const r = await httpGet(url, { accept: "application/vnd.github+json", headers: ghAuthHeaders(ref.host), retries: 2 });
  if (!r.ok) {
    const hint = r.rateLimited
      ? `GitHub search rate-limited (keyless ~10/min). Set GITHUB_TOKEN, run \`gh auth login\`, or retry in ~60s.`
      : `GitHub ${kind} search unavailable (${failedWith(r.status)}).${r.status === 0 ? "" : " Run `gh auth login` for higher-rate access."}`;
    return { items: [], error: hint, stop: r.rateLimited || r.status === 0 };
  }
  try {
    return readPage(r.body, kind);
  } catch {
    return { items: [], error: `GitHub ${kind} search returned an unparseable response.` };
  }
}

// GitHub provider. Covers github.com and GitHub Enterprise hosts. GitHub
// free-text issue/PR search ANDs its terms, so a many-keyword query
// over-constrains to zero. Strategy: try a precise AND of the most-specific
// keywords first; if that's empty, pool single-term results and re-rank by
// keyword coverage so on-topic items beat recency-sorted noise.
export const github: Provider = {
  name: "github",
  matches: (host) => /(^|\.)github\.com$/i.test(host) || /github/i.test(host),

  async search(ref, question, kind, perSource) {
    if (!ref.owner || !ref.repo) {
      return { items: [], notes: ["No owner/repo resolved; cannot query GitHub issues/PRs."] };
    }
    const ranked = rankedKeywords(question);
    if (ranked.length === 0) return { items: [], notes: [`No keywords to search ${kind}s.`] };
    let lastError: string | undefined;

    // 1) Precise: AND of the 3 then 2 most-specific keywords. Finds tightly
    //    on-topic items when they exist; rank by coverage and return.
    for (const terms of uniqueAttempts([ranked.slice(0, 3), ranked.slice(0, 2)])) {
      const { items, error, stop } = await query(ref, terms, kind, perSource * 2);
      if (error) lastError = error;
      if (items.length) return { items: withRankScores(rerank(items, ranked)).slice(0, perSource), notes: partialNotes(lastError) };
      if (stop) return { items: [], notes: [error!] };
    }

    // 2) Broad: union of single-term queries over the top keywords, then re-rank
    //    by how many of the question's keywords each result actually mentions.
    //    Stops a single common term (e.g. "progress" from "in-progress") from
    //    short-circuiting to off-topic, recency-sorted results — the on-topic
    //    term ("cookieless") gets pooled in and rises to the top by coverage.
    const seen = new Map<string, RawItem>();
    for (const t of ranked.slice(0, 3)) {
      const { items, error, stop } = await query(ref, [t], kind, perSource * 2);
      if (error) lastError = error;
      for (const it of items) if (!seen.has(it.ref)) seen.set(it.ref, it);
      if (stop) break;
    }
    const merged = withRankScores(rerank([...seen.values()], ranked)).slice(0, perSource);
    if (merged.length) return { items: merged, notes: partialNotes(lastError) };
    return { items: [], notes: lastError ? [lastError] : [`No ${kind}s matched the question.`] };
  },
};
