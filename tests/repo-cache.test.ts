import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cli, gitRepo, stubCommand } from "./helpers/cli.js";
import { pageCacheFile } from "../src/sources/page-cache.js";
import { runAsk } from "../src/ask.js";

// What lives in a clone folder, and what a clone URL can hold. `git clone` is
// stubbed: it copies a local repository and never reaches a host.

const SECRET = "MARKER-password";
const FILES = { "package.json": '{"name":"demo"}', "src/retry.ts": "export function retryDelay(n: number) {\n  return 100 * 2 ** n;\n}\n" };

let root: string;
let cache: string;
let gitLog: string;
let env: NodeJS.ProcessEnv;

beforeEach(() => {
  env = { ...process.env };
  root = mkdtempSync(join(tmpdir(), "ud-repo-cache-"));
  cache = join(root, "cache");
  gitLog = join(root, "git.log");
  const git = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  gitRepo(join(root, "origin"), FILES);
  stubCommand(
    join(root, "bin"),
    "git",
    `printf 'args %s\\nenv %s %s\\n' "$*" "$GIT_CONFIG_KEY_0" "$GIT_CONFIG_VALUE_0" >> '${gitLog}'
if [ "$1" = clone ]; then
  [ -n "$CLONE_FAILS" ] && { echo "fatal: unable to access" >&2; exit 128; }
  for dest; do url=$prev; prev=$dest; done
  '${git}' clone -q '${join(root, "origin")}' "$dest" && exec '${git}' -C "$dest" remote set-url origin "$url"
  exit 128
fi
exec '${git}' "$@"`,
  );
  // The engine reads its own variable at call time; the brand fixed the default at load.
  process.env.ULTRADOC_CACHE_DIR = cache;
  process.env.ULTRADOC_REPO_DIR = cache;
  vi.stubGlobal("fetch", async () => {
    throw new Error("network disabled in tests");
  });
});
afterEach(() => {
  for (const k of Object.keys(process.env)) if (!(k in env)) delete process.env[k];
  Object.assign(process.env, env);
  vi.unstubAllGlobals();
  rmSync(root, { recursive: true, force: true });
});

const ask = (repo: string, ...more: string[]) => cli("ask", "--repo", repo, "--sources", "code", "--q", "retryDelay", ...more);
const clone = () => join(cache, "github.com-org-demo");

/** git as the fixtures run it: without the developer's own settings. */
const gitIn = (dir: string, ...args: string[]) =>
  execFileSync("git", ["-C", dir, "-c", "user.email=t@example.com", "-c", "user.name=T", ...args], {
    stdio: "pipe",
    env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" },
  });

/** Every file under `dir` that contains `text`. */
function holding(dir: string, text: string): string[] {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((f) => f.isFile() && readFileSync(join(f.parentPath, f.name)).includes(text))
    .map((f) => join(f.parentPath, f.name));
}

describe("a clone folder without its .git", () => {
  function damaged(): string {
    const run = join(clone(), ".ultradoc", "runs", "r1");
    mkdirSync(run, { recursive: true });
    writeFileSync(join(run, "ANSWER.md"), "my answer");
    writeFileSync(join(clone(), "notes.txt"), "my notes");
    return run;
  }

  it("is replaced by the clone, and keeps its runs and answers", async () => {
    const run = damaged();
    const r = await ask("org/demo");
    expect(r.code).toBe(0);
    expect(existsSync(join(clone(), "src/retry.ts"))).toBe(true);
    expect(readFileSync(join(run, "ANSWER.md"), "utf8")).toBe("my answer");
  });

  it("keeps the files that are not ultradoc's too, and says where", async () => {
    damaged();
    const r = await ask("org/demo");
    const [kept] = readdirSync(join(cache, ".kept"));
    expect(readFileSync(join(cache, ".kept", kept!, "notes.txt"), "utf8")).toBe("my notes");
    expect(r.stderr).toContain(join(cache, ".kept", kept!));
  });

  it("is left as it was when the clone fails", async () => {
    const run = damaged();
    process.env.CLONE_FAILS = "1";
    const r = await ask("org/demo");
    expect(r.code).toBe(1);
    expect(readFileSync(join(run, "ANSWER.md"), "utf8")).toBe("my answer");
    expect(readFileSync(join(clone(), "notes.txt"), "utf8")).toBe("my notes");
  });
});

describe("credentials in the repository URL", () => {
  const url = `https://reader:${SECRET}@example.invalid/org/demo`;

  it("reach git through its environment, and nothing else", async () => {
    const r = await ask(url, "--json");
    expect(r.code).toBe(0);
    expect(r.stdout + r.stderr).not.toContain(SECRET);
    expect(holding(cache, SECRET)).toEqual([]);
    const log = readFileSync(gitLog, "utf8");
    expect(log).not.toContain(SECRET);
    const header = `Authorization: Basic ${Buffer.from(`reader:${SECRET}`).toString("base64")}`;
    expect(log).toContain(`env http.https://example.invalid/org/demo.git.extraHeader ${header}`);
  });

  it("stay out of what a failed clone prints", async () => {
    process.env.CLONE_FAILS = "1";
    const r = await ask(url);
    expect(r.code).toBe(1);
    expect(r.stdout + r.stderr).not.toContain(SECRET);
  });

  it("stay out of a doc run and of a drill", async () => {
    const doc = await cli("doc", "--repo", url, "--sources", "code", "--out", join(root, "doc"), "--json");
    const web = await cli("web", "--repo", url, "--url", "https://example.invalid/page", "--out", join(root, "web"));
    for (const r of [doc, web]) expect(r.stdout + r.stderr).not.toContain(SECRET);
    expect(existsSync(join(root, "doc", "meta.json"))).toBe(true);
    expect(holding(root, SECRET)).toEqual([]);
  });

  it.each([
    ["web", "--url"],
    ["ask", "--docs-url"],
  ])("are refused in the URL of a page: %s %s", async (command, option) => {
    const out = join(root, "out");
    const r = await cli(command, "--repo", join(root, "origin"), "--q", "retry", option, `https://reader:${SECRET}@example.invalid/page`, "--out", out);
    expect(r.code).toBe(1);
    expect(r.stdout + r.stderr).not.toContain(SECRET);
    expect(existsSync(out)).toBe(false);
  });

  it("are taken out of a clone made before", async () => {
    await ask("https://example.invalid/org/demo");
    const dir = join(cache, "example.invalid-org-demo");
    execFileSync("git", ["-C", dir, "remote", "set-url", "origin", `https://reader:${SECRET}@example.invalid/org/demo.git`]);
    expect((await ask("https://example.invalid/org/demo")).code).toBe(0);
    expect(readFileSync(join(dir, ".git", "config"), "utf8")).not.toContain(SECRET);
  });
});

describe("two runs in the same second", () => {
  it("never share a directory", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-01-02T03:04:05Z") });
    try {
      const base = { repo: join(root, "origin"), sources: ["code" as const], perSource: 5, semantic: false, refresh: false, json: true };
      const a = await runAsk({ ...base, question: "retryDelay" } as Parameters<typeof runAsk>[0]);
      const b = await runAsk({ ...base, question: "what is demo" } as Parameters<typeof runAsk>[0]);
      expect(b.dir).not.toBe(a.dir);
      expect(JSON.parse(readFileSync(join(a.dir, "meta.json"), "utf8")).question).toBe("retryDelay");
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("cache clean", () => {
  it("removes the clones ultradoc made and leaves every other folder", async () => {
    await ask("org/demo");
    const mine = join(cache, "photos");
    mkdirSync(mine, { recursive: true });
    writeFileSync(join(mine, "a.jpg"), "x");
    gitRepo(join(cache, "my-project"), FILES);
    mkdirSync(join(cache, "models"));
    writeFileSync(join(cache, "models", "mine.bin"), "x");
    writeFileSync(join(cache, "models", "model.json"), "{}");
    const r = await cli("cache", "clean", "--all");
    expect(r.code).toBe(0);
    expect(existsSync(clone())).toBe(false);
    expect(existsSync(join(mine, "a.jpg"))).toBe(true);
    expect(existsSync(join(cache, "my-project", "package.json"))).toBe(true);
    expect(readdirSync(join(cache, "models"))).toEqual(["mine.bin"]);
    expect(r.stdout).toMatch(/left in place, not a clone made by ultradoc: .*photos/);
  });

  it("removes from the shared folders only what ultradoc writes there", async () => {
    const page = pageCacheFile(join(cache, "pages"), "https://docs.foo.dev/a", "native");
    const ours = [page, page.replace(/\.v\d+-/, ".note$&"), join(cache, "pages", "HTTPS_docs_foo_dev_b.v2-firecrawl.txt")];
    const theirs = [join(cache, "pages", "manual.v2-final.txt"), join(cache, "models", "model.json", "draft")];
    for (const f of [...ours, ...theirs]) {
      mkdirSync(join(f, ".."), { recursive: true });
      writeFileSync(f, "x");
    }
    await cli("cache", "clean", "--all");
    expect(ours.filter((f) => existsSync(f))).toEqual([]);
    expect(theirs.filter((f) => !existsSync(f))).toEqual([]);
  });

  it.each([["--repo", "org/demo"], ["--all"]])("%s leaves a checkout that holds unpublished files", async (...which) => {
    await ask("org/demo");
    const draft = join(clone(), "draft.md");
    writeFileSync(draft, "unpublished\n");
    const r = await cli("cache", "clean", ...which);
    expect(readFileSync(draft, "utf8")).toBe("unpublished\n");
    expect(r.stdout).toContain("left in place");
    rmSync(draft);
    await cli("cache", "clean", ...which);
    expect(existsSync(clone())).toBe(false);
  });

  it.each([["--repo", "org/demo"], ["--all"]])("%s leaves a checkout that git cannot look at", async (...which) => {
    await ask("org/demo");
    const draft = join(clone(), "draft.md");
    writeFileSync(draft, "unpublished\n");
    const path = process.env.PATH;
    process.env.PATH = join(root, "nothing-here");
    const r = await cli("cache", "clean", ...which);
    process.env.PATH = path;
    expect(readFileSync(draft, "utf8")).toBe("unpublished\n");
    expect(r.stdout).toContain("git cannot tell");
    rmSync(draft);
    // What a refresh without a network leaves behind.
    writeFileSync(join(clone(), ".git", "FETCH_HEAD"), "");
    await cli("cache", "clean", ...which);
    expect(existsSync(clone())).toBe(false);
  });

  it.each([["--repo", "org/demo"], ["--all"]])("%s leaves a checkout that holds unpushed commits", async (...which) => {
    await ask("org/demo");
    const git = (...args: string[]) => gitIn(clone(), ...args);
    git("switch", "-qc", "mine");
    git("commit", "-q", "--allow-empty", "-m", "work");
    git("switch", "-q", "-");
    const r = await cli("cache", "clean", ...which);
    expect(existsSync(clone())).toBe(true);
    expect(r.stdout).toContain("files, edits or commits of its own");
    git("branch", "-qD", "mine");
    writeFileSync(join(clone(), "package.json"), "{}");
    git("stash", "-q");
    await cli("cache", "clean", ...which);
    expect(existsSync(clone())).toBe(true);
    git("stash", "drop", "-q");
    await cli("cache", "clean", ...which);
    expect(existsSync(clone())).toBe(false);
  });

  it("still removes a clone that was refreshed, and the clone of a tag", async () => {
    const origin = join(root, "origin");
    gitIn(origin, "tag", "v1");
    for (const refreshed of [true, false]) {
      gitIn(root, "clone", "-q", "--depth", "1", ...(refreshed ? [] : ["--branch", "v1"]), `file://${origin}`, clone());
      if (refreshed) {
        gitIn(origin, "commit", "-q", "--allow-empty", "-m", "newer");
        gitIn(clone(), "fetch", "-q", "--depth", "1", "origin", "HEAD");
        gitIn(clone(), "reset", "-q", "--hard", "FETCH_HEAD");
      }
      gitIn(clone(), "remote", "set-url", "origin", "https://github.com/org/demo.git");
      await cli("cache", "clean", "--repo", "org/demo");
      expect(existsSync(clone()), refreshed ? "refreshed" : "tag").toBe(false);
    }
  });

  it("--repo refuses a folder that is not that repository's clone", async () => {
    gitRepo(clone(), FILES);
    const r = await cli("cache", "clean", "--repo", "org/demo");
    expect(existsSync(join(clone(), "package.json"))).toBe(true);
    expect(r.stdout).toContain("left in place");
  });
});

it("two URLs that differ past the readable part of the name do not share a cached page", () => {
  const long = `https://example.com/${"a".repeat(120)}`;
  expect(pageCacheFile("d", `${long}/one`, "native")).not.toBe(pageCacheFile("d", `${long}/two`, "native"));
  expect(pageCacheFile("d", "https://example.com/a-b", "native")).not.toBe(pageCacheFile("d", "https://example.com/a/b", "native"));
});
