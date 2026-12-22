import type { RepoRef } from "./types.js";
import { gitea } from "./providers/gitea.js";

// Links to a file or a commit at the pinned commit, in the shape each forge
// serves. `/blob/<sha>/` is GitHub's and GitLab's: Gitea, Forgejo and Bitbucket
// answer it with a 404, so every citation on those hosts was a dead link.

const isBitbucket = (host: string) => /(^|\.)bitbucket\.org$/i.test(host);

/** The page of a file, anchored on its lines when given. */
export function fileUrl(ref: RepoRef, commit: string | undefined, rel: string, lines?: { start: number; end: number }): string | undefined {
  if (ref.isLocal) return undefined;
  const path = rel.split("/").map(encodeURIComponent).join("/");
  if (isBitbucket(ref.host)) {
    return `${ref.webUrl}/src/${commit ?? "HEAD"}/${path}${lines ? `#lines-${lines.start}:${lines.end}` : ""}`;
  }
  const anchor = lines ? `#L${lines.start}-L${lines.end}` : "";
  // Markdown opens rendered, where a line anchor points at nothing. Each forge
  // has a parameter for the source view.
  const markdown = !!lines && /\.(md|mdx|markdown)$/i.test(rel);
  if (gitea.matches(ref.host)) {
    const view = commit ? `src/commit/${commit}` : "src";
    return `${ref.webUrl}/${view}/${path}${markdown ? "?display=source" : ""}${anchor}`;
  }
  return `${ref.webUrl}/blob/${commit ?? "HEAD"}/${path}${markdown ? "?plain=1" : ""}${anchor}`;
}

export function commitUrl(ref: RepoRef, sha: string): string | undefined {
  if (ref.isLocal) return undefined;
  return `${ref.webUrl}/${isBitbucket(ref.host) ? "commits" : "commit"}/${sha}`;
}
