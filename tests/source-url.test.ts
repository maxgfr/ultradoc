import { describe, expect, it } from "vitest";
import { resolveRepo } from "../src/clone.js";
import { commitUrl, fileUrl } from "../src/source-url.js";

// Every shape below was opened on the real forge on 2026-12-22: the `/blob/`
// form this used for all of them is a 404 on Codeberg and Bitbucket.
const SHA = "e4c0f1faa0210fa0f8e53aff71a31f64720a5caa";
const lines = { start: 3, end: 9 };
const url = (repo: string, rel: string, at?: typeof lines) => fileUrl(resolveRepo(repo), SHA, rel, at);

describe("fileUrl", () => {
  it("links a file the way its forge serves it", () => {
    expect(url("https://github.com/o/r", "src/a.ts", lines)).toBe(`https://github.com/o/r/blob/${SHA}/src/a.ts#L3-L9`);
    expect(url("https://gitlab.com/g/sub/p", "src/a.ts", lines)).toBe(`https://gitlab.com/g/sub/p/blob/${SHA}/src/a.ts#L3-L9`);
    expect(url("https://codeberg.org/o/r", "src/a.go", lines)).toBe(`https://codeberg.org/o/r/src/commit/${SHA}/src/a.go#L3-L9`);
    expect(url("https://bitbucket.org/o/r", "src/A.java", lines)).toBe(`https://bitbucket.org/o/r/src/${SHA}/src/A.java#lines-3:9`);
  });

  it("opens the source view of markdown, where a line anchor means something", () => {
    expect(url("https://github.com/o/r", "readme.md", lines)).toBe(`https://github.com/o/r/blob/${SHA}/readme.md?plain=1#L3-L9`);
    expect(url("https://codeberg.org/o/r", "README.md", lines)).toBe(`https://codeberg.org/o/r/src/commit/${SHA}/README.md?display=source#L3-L9`);
    expect(url("https://github.com/o/r", "readme.md")).toBe(`https://github.com/o/r/blob/${SHA}/readme.md`);
  });

  it("escapes a path that would otherwise cut the link short", () => {
    expect(url("https://github.com/o/r", "docs/c# guide.txt", lines)).toBe(`https://github.com/o/r/blob/${SHA}/docs/c%23%20guide.txt#L3-L9`);
  });

  it("has no link for a local checkout", () => {
    expect(fileUrl(resolveRepo("tests/fixtures/sample-lib"), SHA, "src/a.ts", lines)).toBeUndefined();
  });
});

describe("commitUrl", () => {
  it("knows Bitbucket spells it differently", () => {
    expect(commitUrl(resolveRepo("https://github.com/o/r"), "abc1234")).toBe("https://github.com/o/r/commit/abc1234");
    expect(commitUrl(resolveRepo("https://bitbucket.org/o/r"), "abc1234")).toBe("https://bitbucket.org/o/r/commits/abc1234");
  });
});
