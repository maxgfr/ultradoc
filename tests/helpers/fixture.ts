import { cpSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { afterAll } from "vitest";

// A private copy of tests/fixtures/<name>, removed when the calling test file
// ends. ultradoc keeps its index, overview and runs in <repo>/.ultradoc, and
// vitest runs the test files in parallel: on the checked-in fixture, one file
// rebuilds or removes that cache between two calls of another.
export function copyFixture(name: string): string {
  // Resolved: on macOS tmpdir() is behind a symlink.
  const root = realpathSync(mkdtempSync(join(tmpdir(), "ultradoc-fixture-")));
  const dir = join(root, name);
  cpSync(resolve("tests/fixtures", name), dir, { recursive: true, filter: (src) => basename(src) !== ".ultradoc" });
  afterAll(() => rmSync(root, { recursive: true, force: true }));
  return dir;
}
