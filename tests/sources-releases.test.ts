import { describe, it, expect, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { changelogSections, githubReleaseItems, releasesSource } from "../src/sources/releases.js";
import { buildIndex } from "../src/index/structural.js";
import { resolveRepo } from "../src/clone.js";
import type { RunContext } from "../src/types.js";

const LIB = resolve("tests/fixtures/sample-lib");

function ctxFor(question: string, repo = LIB): RunContext {
  const repoRef = resolveRepo(repo);
  return {
    repoRef,
    repoDir: repo,
    index: buildIndex(repo, repoRef.slug),
    options: {
      repo,
      question,
      sources: ["release"],
      semantic: false,
      webEngine: "auto",
      perSource: 6,
      json: false,
      refresh: true,
    },
  };
}

describe("changelogSections", () => {
  it("splits a changelog into version sections", () => {
    const sections = changelogSections("CHANGELOG.md", "# Changelog\n\n## [2.0.0] - 2024-06-01\n- Big.\n\n## v1.1\n- Small.\n\n1.0.0 / 2023-01-01\n- First.\n");
    expect(sections.map((s) => s.version)).toEqual(["2.0.0", "1.1", "1.0.0"]);
    expect(sections[0]!.lines.join("\n")).toContain("Big.");
  });
});

describe("changelogSections with prereleases", () => {
  it.each([
    ["Version 3.0.0\n-------------\n\n- Remove retry\n\nVersion 2.3.3\n-------------\n\n- Python 3.12\n", ["3.0.0", "2.3.3"]],
    ["5.3.0\n=====\n\n- retry\n\n5.2.0\n=====\n\n- 1.5 times faster\n", ["5.3.0", "5.2.0"]],
    ["## Rails 7.1.0 (October 05, 2023) ##\n\n### Ruby 3.2\n* retry\n\n## Rails 7.0.8 ##\n* fix\n", ["7.1.0", "7.0.8"]],
    ["## Release 1.2.0\n- retry\n## Release 1.1.0\n- fix\n", ["1.2.0", "1.1.0"]],
    ["## [Unreleased]\n- retry\n## [1.0.0] - 2020-01-01\n### Node 18.0\n- fix\n", ["Unreleased", "1.0.0"]],
  ])("reads the version headings of %j", (text, versions) => {
    expect(changelogSections("CHANGES", text).map((s) => s.version)).toEqual(versions);
  });

  it("tells a prerelease from the release it leads to", () => {
    const sections = changelogSections(
      "CHANGELOG.md",
      "## [1.2.0] - 2024-06-01\n- Out.\n\n## [1.2.0-beta.1] - 2024-05-01\n- Try.\n\n## v1.2.0-rc1\n- Try.\n\n## 1.1.0-2024\n- Old.\n",
    );
    expect(sections.map((s) => s.version)).toEqual(["1.2.0", "1.2.0-beta.1", "1.2.0-rc1", "1.1.0"]);
  });
});

describe("releasesSource (offline changelog half)", () => {
  it("surfaces the changelog section that introduced the behavior", async () => {
    const res = await releasesSource(ctxFor("when was the retry backoff added?"));
    expect(res.items.length).toBeGreaterThan(0);
    const top = res.items[0]!;
    expect(top.ref).toBe("release:0.2.0");
    expect(top.snippet).toContain("backoff");
    expect(top.location).toMatch(/^CHANGELOG\.md:\d+-\d+$/);
  });

  it("notes honestly when nothing matches", async () => {
    const res = await releasesSource(ctxFor("zxqv unrelated nonsense"));
    expect(res.items).toEqual([]);
    expect(res.notes.join(" ")).toMatch(/no changelog section matched/i);
  });
});

describe("releasesSource on a long version section", () => {
  it("quotes the lines that matched, with the date the heading carried", async () => {
    // vite's 6.0.0 section is 290 lines: its first 30 were quoted as evidence
    // about `server.warmup`, which appears 118 lines further down.
    const repo = mkdtempSync(join(tmpdir(), "ultradoc-rel-"));
    const filler = Array.from({ length: 100 }, (_, i) => `- server fix number ${i}`);
    writeFileSync(join(repo, "CHANGELOG.md"), ["# Changelog", "", "## 6.0.0 (2024-11-26)", ...filler, "- handle warmup glob hang", ...filler].join("\n"));
    const res = await releasesSource(ctxFor("when was server.warmup added?", repo));
    expect(res.items).toHaveLength(1);
    const [item] = res.items;
    expect(item!.title).toContain("version 6.0.0 (2024-11-26)");
    expect(item!.snippet).toContain("handle warmup glob hang");
    expect(item!.snippet.split("\n")).toHaveLength(30);
    // The location names the quoted lines, not the whole section.
    const [, start, end] = /:(\d+)-(\d+)$/.exec(item!.location!)!;
    const file = readFileSync(join(repo, "CHANGELOG.md"), "utf8").split("\n");
    expect(file.slice(Number(start) - 1, Number(end)).join("\n")).toBe(item!.snippet);
    rmSync(repo, { recursive: true, force: true });
  });
});

describe("githubReleaseItems (REST mapper)", () => {
  const canned = [
    {
      tag_name: "v5.2.0",
      name: "v5.2.0",
      published_at: "2024-04-02T10:00:00Z",
      html_url: "https://github.com/o/r/releases/tag/v5.2.0",
      body: "## What's new\n- Heartbeat ping interval is now configurable.",
    },
    {
      tag_name: "v5.1.0",
      name: "v5.1.0",
      published_at: "2024-02-02T10:00:00Z",
      html_url: "https://github.com/o/r/releases/tag/v5.1.0",
      body: "- Unrelated fixes only.",
    },
  ];

  it("keeps only releases whose notes mention the keywords", () => {
    const items = githubReleaseItems(canned, ["heartbeat", "ping"]);
    expect(items).toHaveLength(1);
    expect(items[0]!.ref).toBe("release:v5.2.0");
    expect(items[0]!.url).toContain("/releases/tag/v5.2.0");
    expect(items[0]!.title).toContain("2024-04-02");
  });

  it("quotes the part of long notes that mentions the keyword", () => {
    const body = `${"- Something else entirely, at some length.\n".repeat(60)}- Heartbeat ping interval is now configurable.\n${"- And more.\n".repeat(60)}`;
    const [item] = githubReleaseItems([{ ...canned[0], body }], ["heartbeat"]);
    expect(item!.snippet).toContain("Heartbeat ping interval");
    expect(item!.snippet.length).toBeLessThan(1300);
  });
});

it("does not read an answer without a list as a repo without releases", async () => {
  vi.stubGlobal("fetch", async () => new Response('{"message":"Server Error"}'));
  const path = process.env.PATH;
  process.env.PATH = ""; // no gh
  const base = ctxFor("retry backoff");
  const res = await releasesSource({ ...base, repoRef: { ...base.repoRef, host: "github.com", owner: "o", repo: "r", isLocal: false } });
  process.env.PATH = path;
  vi.unstubAllGlobals();
  expect(res.notes.join(" ")).toMatch(/without a list of releases/);
  expect(res.notes.join(" ")).not.toMatch(/has no GitHub releases/);
});
