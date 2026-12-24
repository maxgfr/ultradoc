import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { rerank, github } from "../src/providers/github.js";
import { providerFor } from "../src/providers/registry.js";
import { assignIds } from "../src/dossier.js";
import * as util from "../src/util.js";
import { resolveRepo } from "../src/clone.js";
import { discussionsSource } from "../src/sources/discussions.js";
import { releasesSource } from "../src/sources/releases.js";
import type { EvidenceItem, RepoRef, RunContext } from "../src/types.js";
import { stubCommand } from "./helpers/cli.js";

type RawItem = Omit<EvidenceItem, "id">;

const item = (ref: string, title: string, snippet: string, score = 1): RawItem => ({
  source: "pr",
  title,
  ref,
  snippet,
  score,
});

describe("github rerank", () => {
  it("ranks items by how many query keywords they mention", () => {
    const items = [
      item("pr#1", "Added documentation for goal attribution", "docs only", 1),
      item("pr#2", "Force cookieless tracking option", "adds cookieless tracking consent", 1),
      item("pr#3", "Tracker tweak", "minor tracking change", 1),
    ];
    const ranked = ["cookieless", "tracking", "consent", "tracker"];
    const out = rerank(items, ranked);
    expect(out[0]!.ref).toBe("pr#2"); // covers cookieless+tracking+consent
    expect(out[out.length - 1]!.ref).toBe("pr#1"); // covers none
  });

  it("breaks coverage ties by GitHub score", () => {
    const items = [item("pr#1", "tracking a", "x", 2), item("pr#2", "tracking b", "y", 9)];
    const out = rerank(items, ["tracking"]);
    expect(out[0]!.ref).toBe("pr#2");
  });
});

describe("providerFor", () => {
  it("selects github, gitlab, or the generic fallback by host", () => {
    expect(providerFor("github.com").name).toBe("github");
    expect(providerFor("gitlab.com").name).toBe("gitlab");
    expect(providerFor("bitbucket.org").name).toBe("generic");
  });
});

describe("github search that did not finish", () => {
  afterEach(() => vi.restoreAllMocks());
  const ref: RepoRef = { raw: "o/r", host: "github.com", owner: "o", repo: "r", isLocal: false, slug: "o-r" };
  const answer =
    (body: unknown, status = 200, headers = {}) =>
    async () =>
      new Response(JSON.stringify(body), { status, headers });
  const hit = { number: 7, title: "cookieless mode", state: "open", html_url: "https://github.com/o/r/issues/7", body: "x" };
  const search = (...answers: (() => Promise<Response>)[]) => {
    vi.spyOn(util, "have").mockReturnValue(false);
    const last = answers[answers.length - 1]!;
    vi.stubGlobal(
      "fetch",
      vi.fn(() => (answers.shift() ?? last)()),
    );
    return github.search(ref, "how does cookieless tracking consent work", "issue", 6);
  };

  it("says the results are partial when the quota ran out half way", async () => {
    const limited = answer({}, 403, { "x-ratelimit-remaining": "0" });
    const none = answer({ items: [] });
    const out = await search(none, none, answer({ items: [hit] }), limited);
    expect(out.items.map((i) => i.ref)).toEqual(["issue#7"]);
    expect(out.notes.join(" ")).toMatch(/rate-limited.*partial/i);
  });

  it("tells a merged PR from one that was turned down", async () => {
    const pr = (number: number, merged_at: string | null) => ({ ...hit, number, state: "closed", pull_request: { merged_at } });
    const { items } = await search(answer({ items: [pr(1, "2023-10-16T00:00:00Z"), pr(2, null)] }));
    expect(items.map((i) => i.title)).toEqual(["#1 cookieless mode [merged]", "#2 cookieless mode [closed]"]);
    expect(items[0]!.snippet).toContain("state: merged");
  });

  it("keeps the on-topic order in the score the dossier sorts by", async () => {
    // GitHub scores every result 1, so the reranked order was dropped and the
    // items came out by the alphabetical order of their numbers.
    const issue = (number: number, title: string) => ({ ...hit, number, title, score: 1 });
    const { items } = await search(answer({ items: [issue(12, "tracking"), issue(700, "cookieless tracking consent")] }));
    expect(assignIds([{ source: "issue", items, notes: [] }]).map((i) => i.ref)).toEqual(["issue#700", "issue#12"]);
  });

  it("does not read GitHub giving up as nothing matching", async () => {
    const out = await search(answer({ incomplete_results: true, items: [] }));
    expect(out.notes.join(" ")).toMatch(/timed out/i);
    expect(out.notes.join(" ")).not.toMatch(/No issues matched/);
  });

  it("does not read an answer without a list as nothing matching", async () => {
    const out = await search(answer({ message: "Server Error" }));
    expect(out.notes.join(" ")).not.toMatch(/No issues matched/);
    expect(out.notes.length).toBeGreaterThan(0);
  });

  it("does not offer a login as the cure for being offline", async () => {
    const out = await search(async () => {
      throw new TypeError("fetch failed");
    });
    expect(out.notes.join(" ")).toMatch(/offline/);
    expect(out.notes.join(" ")).not.toMatch(/gh auth login/);
  });
});

describe("github rate-limit short-circuit", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("stops after the first rate-limited response instead of firing the full burst", async () => {
    // Force the REST path (no gh CLI), then make every request rate-limited.
    vi.spyOn(util, "have").mockReturnValue(false);
    const fetchMock = vi.fn().mockResolvedValue({
      ok: false,
      status: 403,
      headers: new Headers({ "x-ratelimit-remaining": "0" }),
      body: null,
      arrayBuffer: async () => new ArrayBuffer(0),
    } as unknown as Response);
    vi.stubGlobal("fetch", fetchMock);

    const ref: RepoRef = { raw: "o/r", host: "github.com", owner: "o", repo: "r", isLocal: false, slug: "o-r" };
    const out = await github.search(ref, "how does cookieless tracking consent work", "issue", 6);

    expect(out.items).toEqual([]);
    expect(out.notes.join(" ")).toMatch(/rate-limited/i);
    // A single rate-limited precise query ends the whole search (no 12-call burst).
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("a repository on a GitHub Enterprise server", () => {
  const path = process.env.PATH;
  afterEach(() => {
    process.env.PATH = path;
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it("is asked about on that server, without the token of github.com", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ud-ghe-"));
    stubCommand(dir, "gh", `echo "$1 $2 $3" >> '${dir}/gh.log'\nexit 1`);
    vi.stubEnv("GITHUB_TOKEN", "MARKER-token");
    const requests: string[] = [];
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      requests.push(`${url} ${JSON.stringify([...new Headers(init?.headers)])}`);
      return new Response("{}", { status: 404 });
    });
    const ask = async (repo: string) => {
      const repoRef = resolveRepo(repo);
      const ctx = { repoRef, repoDir: dir, index: { docFiles: [] }, options: { question: "retry backoff", perSource: 3 } } as unknown as RunContext;
      await github.search(repoRef, "retry backoff", "issue", 3);
      await releasesSource(ctx);
      await discussionsSource(ctx);
    };
    await ask("https://github.corp.example/team/app");
    expect(requests.length).toBeGreaterThan(1);
    expect(requests.filter((r) => !r.startsWith("https://github.corp.example/api/v3/"))).toEqual([]);
    expect(requests.join("\n")).not.toContain("MARKER-token");
    const calls = readFileSync(join(dir, "gh.log"), "utf8").trim().split("\n");
    expect(calls.filter((c) => !c.includes("--hostname github.corp.example"))).toEqual([]);

    requests.length = 0;
    await ask("https://github.com/team/app");
    expect(requests.filter((r) => !r.startsWith("https://api.github.com/") || !r.includes("MARKER-token"))).toEqual([]);
    rmSync(dir, { recursive: true, force: true });
  });
});
