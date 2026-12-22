import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { historySource } from "../src/sources/history.js";
import { ensureHistoryDepth, resolveRepo } from "../src/clone.js";
import { sh } from "../src/util.js";
import type { RunContext, StructuralIndex } from "../src/types.js";

let repo: string;

function git(...args: string[]): void {
  const res = sh("git", ["-C", repo, ...args]);
  if (!res.ok) throw new Error(`git ${args.join(" ")} failed: ${res.stderr}`);
}

beforeAll(() => {
  repo = mkdtempSync(join(tmpdir(), "ultradoc-hist-"));
  sh("git", ["init", "-q", repo]);
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "Test");
  writeFileSync(join(repo, "lib.ts"), "export const VERSION = 1;\n");
  git("add", "-A");
  git("commit", "-q", "-m", "initial commit");
  writeFileSync(join(repo, "lib.ts"), "export const VERSION = 1;\nexport function retryBackoff(attempt: number): number {\n  return 2 ** attempt;\n}\n");
  git("add", "-A");
  git("commit", "-q", "-m", "feat: add retryBackoff helper");
});

afterAll(() => {
  rmSync(repo, { recursive: true, force: true });
});

function ctxFor(question: string): RunContext {
  return {
    repoRef: resolveRepo(repo),
    repoDir: repo,
    index: { docFiles: [], symbols: [], packages: [] } as unknown as StructuralIndex,
    options: {
      repo,
      question,
      sources: ["history"],
      semantic: false,
      webEngine: "auto",
      perSource: 6,
      json: false,
      refresh: false,
    },
  };
}

describe("historySource", () => {
  it("finds the commit that introduced a symbol via pickaxe", async () => {
    const res = await historySource(ctxFor("when was retryBackoff added?"));
    expect(res.items.length).toBeGreaterThan(0);
    const top = res.items[0]!;
    expect(top.ref).toMatch(/^commit:[0-9a-f]+$/);
    expect(top.title).toContain("add retryBackoff helper");
    expect(top.snippet).toContain("retryBackoff");
  });

  it("reports honestly when nothing in the history matches", async () => {
    const res = await historySource(ctxFor("zxqv unrelated nonsense"));
    expect(res.items).toEqual([]);
    expect(res.notes.join(" ")).toMatch(/no commit history matched/i);
  });
});

describe("historySource on a name with a life behind it", () => {
  let busy: string;
  const run = (...args: string[]) => {
    const res = sh("git", ["-C", busy, ...args]);
    if (!res.ok) throw new Error(`git ${args.join(" ")} failed: ${res.stderr}`);
  };
  const ask = (repoDir: string, question: string) => historySource({ ...ctxFor(question), repoDir });

  beforeAll(() => {
    busy = mkdtempSync(join(tmpdir(), "ultradoc-busy-"));
    sh("git", ["init", "-q", busy]);
    run("config", "user.email", "test@example.com");
    run("config", "user.name", "Test");
    let body = "export const VERSION = 1;\n";
    for (const [i, subject] of ["start", "feat: add warmupFiles", "one", "two", "three", "four", "five", "six"].entries()) {
      if (i > 0) body += `warmupFiles(${i});\n`;
      writeFileSync(join(busy, "lib.ts"), body);
      run("add", "-A");
      run("commit", "-q", "-m", subject, "--date", `2024-01-0${i + 1}T00:00:00Z`);
    }
  });
  afterAll(() => rmSync(busy, { recursive: true, force: true }));

  it("finds the commit that introduced it, and says which one that is", async () => {
    // The five newest matches were all there was, with nothing to say so: "when
    // was X introduced" was answered with its latest refactor.
    const res = await ask(busy, "when was warmupFiles introduced?");
    const first = res.items.filter((it) => it.meta?.earliest);
    expect(first.map((it) => it.title)).toEqual([expect.stringContaining("feat: add warmupFiles (2024-01-02)")]);
    expect(first[0]!.snippet).toContain('earliest commit in the available history that touches "warmupFiles"');
    expect(res.notes.join(" ")).toContain("7 commits touch it");
  });

  it("does not search the history for the verb of the question", async () => {
    const res = await ask(busy, "when was warmupFiles introduced?");
    expect(new Set(res.items.flatMap((it) => it.meta!.matchedKeywords as string[]))).toEqual(new Set(["warmupFiles"]));
  });

  it("never dates anything by the commit a shallow clone was cut at", async () => {
    // Git shows that commit adding the whole tree, so it matched every keyword:
    // offline, any "when was X added" was answered with the latest commit.
    const shallow = mkdtempSync(join(tmpdir(), "ultradoc-shallow-"));
    sh("git", ["clone", "-q", "--depth", "1", `file://${busy}`, shallow]);
    sh("git", ["-C", shallow, "remote", "set-url", "origin", "file:///nowhere/at/all"]);
    const res = await ask(shallow, "when was warmupFiles introduced?");
    expect(res.items).toEqual([]);
    expect(res.notes.join(" ")).toMatch(/dates nothing/);
    rmSync(shallow, { recursive: true, force: true });
  });
});

describe("ensureHistoryDepth", () => {
  it("is a no-op on a full (non-shallow) repo", async () => {
    const r = await ensureHistoryDepth(repo);
    expect(r.ok).toBe(true);
    expect(r.note).toBeUndefined();
  });

  it("reports a non-git directory honestly", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ultradoc-nogit-"));
    const r = await ensureHistoryDepth(dir);
    expect(r.ok).toBe(false);
    expect(r.note).toMatch(/not a git/i);
    rmSync(dir, { recursive: true, force: true });
  });
});
