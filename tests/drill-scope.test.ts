import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cli, stubCommand } from "./helpers/cli.js";

const MONO = resolve("tests/fixtures/sample-mono");
const LIB = resolve("tests/fixtures/sample-lib");

let root: string;
let run: string;
let path: string | undefined;
beforeEach(() => {
  path = process.env.PATH;
  root = mkdtempSync(join(tmpdir(), "ud-scope-"));
  run = join(root, "run");
  vi.stubGlobal("fetch", async () => {
    throw new Error("network disabled in tests");
  });
});
afterEach(() => {
  process.env.PATH = path;
  vi.unstubAllGlobals();
  rmSync(root, { recursive: true, force: true });
});

const refs = () => (JSON.parse(readFileSync(join(run, "evidence.json"), "utf8")) as { ref: string }[]).map((e) => e.ref);

describe("a drill added to a run stays in its scope", () => {
  beforeEach(async () => {
    expect((await cli("ask", "--repo", MONO, "--package", "api", "--sources", "code", "--q", "server", "--out", run)).code).toBe(0);
  });

  it("refuses another package", async () => {
    const before = readFileSync(join(run, "evidence.json"), "utf8");
    const r = await cli("code", "--repo", MONO, "--package", "web", "--q", "render", "--run", run);
    expect(r.code).toBe(1);
    expect(r.stderr).toMatch(/limited to package/);
    expect(readFileSync(join(run, "evidence.json"), "utf8")).toBe(before);
  });

  it("refuses another repository", async () => {
    const r = await cli("code", "--repo", LIB, "--q", "retry", "--run", run);
    expect(r.code).toBe(1);
    expect(refs().every((ref) => ref.startsWith("packages/api"))).toBe(true);
  });

  it("applies the run's package when none is given", async () => {
    const r = await cli("code", "--repo", MONO, "--q", "render server", "--run", run);
    expect(r.code).toBe(0);
    expect(r.stderr).toMatch(/limited to package/);
    expect(refs().every((ref) => ref.startsWith("packages/api"))).toBe(true);
  });
});

describe("a drill of a local path spelled like the run's", () => {
  it("is refused when the path is another folder", async () => {
    for (const at of ["one", "two"]) {
      mkdirSync(join(root, at, "repo"), { recursive: true });
      writeFileSync(join(root, at, "repo", "a.ts"), `export function example(): string {\n  return "${at}";\n}\n`);
    }
    const from = process.cwd();
    try {
      process.chdir(join(root, "one"));
      expect((await cli("ask", "--repo", "./repo", "--sources", "code", "--q", "example", "--out", run)).code).toBe(0);
      expect((await cli("code", "--repo", "./repo", "--q", "example", "--run", run)).code).toBe(0);
      process.chdir(join(root, "two"));
      const r = await cli("code", "--repo", "./repo", "--q", "example", "--run", run);
      expect(r.code).toBe(1);
      expect(readFileSync(join(run, "evidence.json"), "utf8")).not.toContain("two");
    } finally {
      process.chdir(from);
    }
  });
});

describe("--json does not hide a failed search", () => {
  it("writes the notes on stderr and the dossier to --out", async () => {
    stubCommand(join(root, "bin"), "gh", 'echo \'{"incomplete_results":true,"items":[]}\'');
    vi.stubGlobal("fetch", async () => new Response("no", { status: 503 }));
    stubCommand(join(root, "bin"), "git", 'for d; do :; done; [ "$1" = clone ] && mkdir -p "$d/.git"; exit 0');
    process.env.ULTRADOC_REPO_DIR = join(root, "cache");
    try {
      const r = await cli("issues", "--repo", "acme/demo", "--q", "retryDelay", "--json", "--out", run);
      expect(JSON.parse(r.stdout)).toEqual([]);
      expect(r.stderr).toMatch(/note: .*(timed out|incomplete|failed)/i);
      expect(JSON.parse(readFileSync(join(run, "meta.json"), "utf8")).notes.length).toBeGreaterThan(0);
    } finally {
      delete process.env.ULTRADOC_REPO_DIR;
    }
  });

  it("refuses --run with --out before retrieving", async () => {
    const r = await cli("code", "--repo", LIB, "--q", "retry", "--run", run, "--out", join(root, "o"), "--json");
    expect(r.code).toBe(1);
    expect(existsSync(join(root, "o"))).toBe(false);
  });
});

describe("an option the command does not take", () => {
  it.each([
    ["index", "--out"],
    ["overview", "--run"],
    ["verify", "--sources"],
    ["ask", "--run"],
    ["check", "--max-verify"],
    ["cache", "--out"],
  ])("%s %s exits 2 and writes nothing", async (command, flag) => {
    const r = await cli(command, flag, run);
    expect(r.code).toBe(2);
    expect(r.stderr).toMatch(new RegExp(`${flag} does not apply to`));
    expect(existsSync(run)).toBe(false);
  });
});

describe("--out never overwrites a file ultradoc did not write", () => {
  it.each([
    ["ask", "meta.json", '{"title":"my page"}'],
    ["code", "evidence.json", '{"case":7}'],
    ["doc", "EVIDENCE.md", "# My evidence\n"],
  ])("%s refuses a foreign %s", async (command, name, text) => {
    mkdirSync(run);
    writeFileSync(join(run, name), text);
    const q = command === "doc" ? [] : ["--q", "retry"];
    const r = await cli(command, "--repo", LIB, ...(command === "code" ? [] : ["--sources", "code"]), ...q, "--out", run);
    expect(r.code).toBe(1);
    expect(r.stderr).toMatch(/was not written by ultradoc/);
    expect(readdirSync(run)).toEqual([name]);
    expect(readFileSync(join(run, name), "utf8")).toBe(text);
  });

  it.each([
    ["ask", "drill-plan.json", '{"holes":[]}'],
    ["doc", "DOC.plan.json", '{"chapters":[]}'],
    ["doc", "DOC.todo.md", "# My list\n"],
    ["doc", "ARCHITECTURE.mmd", "flowchart LR\n  mine --> yours\n"],
  ])("%s refuses a plan it did not write: %s", async (command, name, text) => {
    mkdirSync(run);
    writeFileSync(join(run, name), text);
    const args = [command, "--repo", LIB, "--sources", "code", ...(command === "ask" ? ["--q", "retry"] : []), "--out"];
    expect((await cli(...args, run)).code).toBe(1);
    expect(readdirSync(run)).toEqual([name]);
    expect(readFileSync(join(run, name), "utf8")).toBe(text);
    // Its own files are replaced.
    const own = join(root, "own");
    for (let i = 0; i < 2; i++) expect((await cli(...args, own)).code).toBe(0);
  });

  it("overview refuses a foreign file and refreshes its own", async () => {
    const mine = join(root, "README.md");
    writeFileSync(mine, "# mine\n");
    expect((await cli("overview", "--repo", LIB, "--out", mine)).code).toBe(1);
    expect(readFileSync(mine, "utf8")).toBe("# mine\n");
    const own = join(root, "OVERVIEW.md");
    expect((await cli("overview", "--repo", LIB, "--out", own)).code).toBe(0);
    expect((await cli("overview", "--repo", LIB, "--out", own, "--refresh")).code).toBe(0);
  });

  it("a second ask into the same dossier still works", async () => {
    for (const q of ["retry", "backoff"]) expect((await cli("ask", "--repo", LIB, "--sources", "code", "--q", q, "--out", run)).code).toBe(0);
  });
});
