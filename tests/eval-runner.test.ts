import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

// The runner, given an engine that writes a fixed evidence.json.

const dir = mkdtempSync(join(tmpdir(), "ud-evals-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function verdict(caseId: string, evidence: string): boolean {
  const bundle = join(dir, "engine.mjs");
  writeFileSync(
    bundle,
    `import { mkdirSync, writeFileSync } from "node:fs";
const out = process.argv[process.argv.indexOf("--out") + 1];
mkdirSync(out, { recursive: true });
writeFileSync(out + "/evidence.json", ${JSON.stringify(evidence)});`,
  );
  const r = spawnSync(process.execPath, ["evals/run.mjs", "--suite", "offline", "--filter", caseId, "--bundle", bundle, "--json"], { encoding: "utf8" });
  const summary = JSON.parse(r.stdout) as { cases: number; passed: number };
  expect(summary.cases).toBe(1);
  expect(r.status).toBe(summary.passed ? 0 : 1);
  return summary.passed === 1;
}

describe("the evidence evaluation rejects evidence that is not evidence", () => {
  const item = { id: "E1", source: "code", ref: "src/a.ts:1", title: "a", snippet: "a", score: 1 };

  it("takes no result where none is expected", () => {
    expect(verdict("lib-no-keywords-graceful", "[]")).toBe(true);
  });

  it.each([
    ["an empty record", [{}]],
    ["a list of nothing", [null]],
    ["an invented result", [item]],
    ["one id twice", [item, item]],
    ["no list", {}],
  ])("rejects %s", (_name, evidence) => {
    expect(verdict("lib-no-keywords-graceful", JSON.stringify(evidence))).toBe(false);
  });
});
