import { afterEach, beforeEach, describe, it, expect, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { stubCommand } from "./helpers/cli.js";
import { docsSource, getDocText } from "../src/sources/docs.js";
import { pageCacheFile } from "../src/sources/page-cache.js";
import { htmlToText, nearestHeading, excerptsFromText } from "../src/sources/fetch.js";
import { resolveRepo } from "../src/clone.js";
import { buildIndex } from "../src/index/structural.js";
import type { RunContext } from "../src/types.js";

function ctxFor(repo: string, question: string): RunContext {
  const repoRef = resolveRepo(repo);
  return {
    repoRef,
    repoDir: repo,
    index: buildIndex(repo, repoRef.slug),
    options: {
      repo,
      question,
      sources: ["docs"],
      semantic: false,
      webEngine: "auto",
      perSource: 6,
      json: false,
      refresh: true,
    },
  };
}

describe("nearestHeading", () => {
  const lines = ["# Title", "intro", "## Section A", "```", "# not a heading (code)", "```", "inside section A", "## Section B", "inside section B"];
  it("returns the closest preceding heading", () => {
    expect(nearestHeading(lines, 6)).toBe("Section A");
    expect(nearestHeading(lines, 8)).toBe("Section B");
    expect(nearestHeading(lines, 1)).toBe("Title");
  });
  it("ignores heading-lookalikes inside fenced code blocks", () => {
    expect(nearestHeading(lines, 4)).toBe("Section A");
  });
  it("returns undefined when no heading precedes the anchor", () => {
    expect(nearestHeading(["no headings here"], 0)).toBeUndefined();
  });
});

describe("htmlToText headings", () => {
  it("keeps h1-h6 structure as markdown markers", () => {
    const text = htmlToText('<h2 class="x">Configuration</h2><p>set the option</p>');
    expect(text).toContain("## Configuration");
  });
});

describe("excerptsFromText", () => {
  it("carries the section heading into the title and meta", () => {
    const text = "# Guide\nintro\n## Retry policy\nthe client retries on 429";
    const items = excerptsFromText(text, "https://x.test/docs", "Docs", "docs", "how does retry work on 429?", 6);
    expect(items.length).toBeGreaterThan(0);
    expect(items[0]!.title).toBe("Docs § Retry policy");
    expect(items[0]!.meta?.heading).toBe("Retry policy");
  });
});

describe("docsSource headings", () => {
  it("titles in-repo markdown excerpts with their section heading", async () => {
    const res = await docsSource(ctxFor(resolve("tests/fixtures/sample-lib"), "how does the retry backoff work?"));
    const readme = res.items.find((i) => i.ref === "README.md");
    expect(readme).toBeDefined();
    expect(readme!.title).toContain("§ Retry and backoff");
    expect(readme!.meta?.heading).toBe("Retry and backoff");
  });
});

describe("external-docs cache TTL", () => {
  const url = "https://docs.test/guide";
  let repoDir: string;
  let cacheFile: string;
  const prevFirecrawl = process.env.ULTRADOC_FIRECRAWL;

  // Pin the extractor: with Firecrawl left at its default base, whether these
  // assertions hold would depend on whether the machine running the suite
  // happens to have the container up.
  beforeEach(() => {
    process.env.ULTRADOC_FIRECRAWL = "off";
  });
  afterEach(() => {
    if (prevFirecrawl === undefined) delete process.env.ULTRADOC_FIRECRAWL;
    else process.env.ULTRADOC_FIRECRAWL = prevFirecrawl;
    vi.restoreAllMocks();
    if (repoDir) rmSync(repoDir, { recursive: true, force: true });
  });

  function seedCache(text: string): void {
    repoDir = mkdtempSync(join(tmpdir(), "ud-extdocs-"));
    const dir = join(repoDir, ".ultradoc", "extdocs");
    mkdirSync(dir, { recursive: true });
    cacheFile = pageCacheFile(dir, url, "native");
    writeFileSync(cacheFile, text);
  }

  it("serves a fresh cached copy without hitting the network", async () => {
    seedCache("cached guide body");
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const r = await getDocText(repoDir, url);
    expect(r.text).toBe("cached guide body");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  // The cache key carries the extractor identity: a native entry must NOT be
  // served to a run that would extract with Firecrawl, or a week-old
  // regex-stripped copy shadows the better extractor for the whole TTL.
  it("keys the cache file on the extractor", () => {
    const dir = "/tmp/x";
    expect(pageCacheFile(dir, url, "native")).toMatch(/\.v3-native\.txt$/);
    expect(pageCacheFile(dir, url, "firecrawl")).toMatch(/\.v3-firecrawl\.txt$/);
    expect(pageCacheFile(dir, url, "native")).not.toBe(pageCacheFile(dir, url, "firecrawl"));
  });

  it("refetches once the cached copy is older than the TTL", async () => {
    seedCache("stale body");
    const old = Date.now() / 1000 - 200 * 3600; // 200h ago, past the 168h default
    utimesSync(cacheFile, old, old);
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      headers: new Headers({ "content-type": "text/html" }),
      body: null,
      arrayBuffer: async () => new TextEncoder().encode("<p>fresh body</p>").buffer,
    } as unknown as Response);
    vi.stubGlobal("fetch", fetchMock);
    const r = await getDocText(repoDir, url);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(r.text).toContain("fresh body");
  });

  it("says of a cached sign-in page what it said when it fetched it", async () => {
    repoDir = mkdtempSync(join(tmpdir(), "ud-extdocs-"));
    const login = "<html><body><h1>Sign in</h1><p>Enter your account to read the guide.</p><input type='password'></body></html>";
    const landed = () => Object.defineProperty(new Response(login, { headers: { "content-type": "text/html" } }), "url", { value: "https://docs.test/login" });
    const fetchMock = vi.fn(async () => landed());
    vi.stubGlobal("fetch", fetchMock);
    const first = await getDocText(repoDir, url);
    expect(first.note).toContain("sign-in page");
    const calls = fetchMock.mock.calls.length;
    const second = await getDocText(repoDir, url);
    expect(fetchMock).toHaveBeenCalledTimes(calls);
    expect(second).toMatchObject({ text: first.text, note: first.note });
  });

  it("keeps the copy of a page that now answers with a sign-in page", async () => {
    seedCache("the guide as it was");
    const old = Date.now() / 1000 - 200 * 3600;
    utimesSync(cacheFile, old, old);
    const login = "<html><body><h1>Sign in</h1><p>Enter your account to read the guide.</p><input type='password'></body></html>";
    const landed = () => Object.defineProperty(new Response(login, { headers: { "content-type": "text/html" } }), "url", { value: "https://docs.test/login" });
    vi.stubGlobal("fetch", async () => landed());
    for (let i = 0; i < 2; i++) {
      const r = await getDocText(repoDir, url);
      expect(r.text).toBe("the guide as it was");
      expect(r.note).toMatch(/stale cached copy.*sign-in page/);
    }
  });

  it("serves the cached text of a PDF, whichever tool read it", async () => {
    repoDir = mkdtempSync(join(tmpdir(), "ud-extdocs-"));
    const path = process.env.PATH;
    stubCommand(join(repoDir, "bin"), "pdftotext", `echo "${"The client retries every idempotent request twice. ".repeat(12)}"`);
    vi.stubEnv("ULTRADOC_PDF_ENGINE", "pdftotext");
    const fetchMock = vi.fn(async () => new Response("%PDF-1.4\n", { headers: { "content-type": "application/pdf" } }));
    vi.stubGlobal("fetch", fetchMock);
    const first = await getDocText(repoDir, `${url}.pdf`);
    const second = await getDocText(repoDir, `${url}.pdf`);
    vi.unstubAllEnvs();
    process.env.PATH = path;
    expect(first).toMatchObject({ extractor: "pdftotext" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(second).toMatchObject({ text: first.text, extractor: "pdftotext" });
  });

  it("asks a site once for a page several questions want at the same time", async () => {
    repoDir = mkdtempSync(join(tmpdir(), "ud-extdocs-"));
    const fetchMock = vi.fn(async () => new Response("<p>The guide body.</p>", { headers: { "content-type": "text/html" } }));
    vi.stubGlobal("fetch", fetchMock);
    const read = await Promise.all(Array.from({ length: 8 }, () => getDocText(repoDir, url)));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(new Set(read.map((r) => r.text)).size).toBe(1);
  });

  it("falls back to the stale copy with a note when the refetch fails", async () => {
    seedCache("stale but usable");
    const old = Date.now() / 1000 - 200 * 3600;
    utimesSync(cacheFile, old, old);
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValue({ ok: false, status: 503, headers: new Headers(), body: null, arrayBuffer: async () => new ArrayBuffer(0) } as unknown as Response),
    );
    const r = await getDocText(repoDir, url);
    expect(r.text).toBe("stale but usable");
    expect(r.note).toMatch(/stale cached copy/i);
  });
});
