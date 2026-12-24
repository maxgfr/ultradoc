import { mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { applyVerdicts, runVerify, VERIFY_MAX } from "../src/verify.js";
import { checkRun, formatCheckReport } from "../src/check.js";
import { claimCoverage } from "../src/citations.js";
import type { EvidenceItem } from "../src/types.js";
import { cli } from "./helpers/cli.js";

// A verdict is about one claim text and one excerpt. Whatever changes either,
// or leaves a pair unjudged, must not read as verified.

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ud-binding-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const item = (id: string, snippet: string): EvidenceItem => ({ id, source: "web", title: id, ref: "https://example.org/a", score: 1, snippet });
const put = (name: string, value: unknown) => writeFileSync(join(dir, name), typeof value === "string" ? value : JSON.stringify(value));
const todo = () => JSON.parse(readFileSync(join(dir, "VERIFY.todo.json"), "utf8")) as { pairs: Record<string, unknown>[] };
const apply = (rows: unknown, answerFile?: string) => {
  put("verdicts.json", rows);
  return applyVerdicts(dir, join(dir, "verdicts.json"), { answerFile } as never);
};
const judge = (verdict = "supported") => todo().pairs.map((p) => ({ ...p, verdict, note: "read" }));
const gate = (opts = {}) => checkRun(dir, { semantic: true, ...opts });

function run(answer = "The delay is 100 milliseconds [E1]."): void {
  put("evidence.json", [item("E1", "delay = 100 ms")]);
  put("ANSWER.md", answer);
  runVerify(dir);
}

describe("a verdict counts only for what it was given on", () => {
  it("passes when nothing changed", () => {
    run();
    expect(apply(judge()).ok).toBe(true);
    expect(gate({ strict: true })).toMatchObject({ ok: true, errors: [] });
  });

  it("is refused by check when the evidence behind the id changed", () => {
    run();
    apply(judge());
    put("evidence.json", [item("E1", "delay = 9000 ms")]);
    const r = gate();
    expect(r.ok).toBe(false);
    expect(r.errors.join()).toMatch(/evidence changed since/);
  });

  it("is refused by apply when the claim was rewritten", () => {
    run();
    const rows = judge();
    put("ANSWER.md", "The delay is 9000 milliseconds [E1].");
    expect(() => apply(rows)).toThrow(/another claim text or other evidence \(C1\/E1\)/);
  });

  it("is refused when the spaces inside a literal changed, and not when the prose was reflowed", () => {
    run("The function returns the literal `a  b` to its caller [E1].");
    const rows = judge();
    expect(apply(rows).ok).toBe(true);
    put("ANSWER.md", "The function returns\nthe  literal `a  b` to its caller [E1].");
    expect(gate().ok).toBe(true);
    put("ANSWER.md", "The function returns the literal `a b` to its caller [E1].");
    expect(gate().ok).toBe(false);
    expect(() => apply(rows)).toThrow(/another claim text/);
  });

  it("is refused by apply when the evidence was replaced", () => {
    run();
    const rows = judge();
    put("evidence.json", [item("E1", "delay = 9000 ms")]);
    expect(() => apply(rows)).toThrow(/another claim text or other evidence/);
  });

  it("is refused by apply when a new claim took its id", () => {
    run();
    const rows = judge();
    put("ANSWER.md", "The delay is forever, always [E1].\n\nThe delay is 100 milliseconds [E1].");
    expect(() => apply(rows)).toThrow(/C1\/E1/);
  });

  it("is refused when it does not say what it was given on", () => {
    run();
    expect(() => apply([{ claimId: "C1", evidenceId: "E1", verdict: "supported" }])).toThrow(/copy each pair's `sig`/);
  });

  it("needs only its ids and sig, as a subagent returns it", () => {
    run();
    const rows = todo().pairs.map(({ claimId, evidenceId, sig }) => ({ claimId, evidenceId, sig, verdict: "supported", note: "" }));
    expect(apply(rows).ok).toBe(true);
    expect(gate().ok).toBe(true);
  });

  it("is about the answer file the worklist was built from", () => {
    put("evidence.json", [item("E1", "delay = 100 ms")]);
    put("ANSWER.md", "Something else entirely is said here [E1].");
    put("OTHER.md", "The delay is 100 milliseconds [E1].");
    runVerify(dir, { answerFile: "OTHER.md" });
    expect(apply(judge()).ok).toBe(true);
    expect(gate({ answerFile: "OTHER.md" }).ok).toBe(true);
    expect(gate().ok).toBe(false);
  });
});

describe("a pair nobody judged is not verified", () => {
  it("fails --apply on the untouched worklist, and its report does not say backed", async () => {
    run();
    const r = await cli("verify", "--run", dir, "--apply", "VERIFY.todo.json");
    expect(r.code).toBe(1);
    expect(r.stdout).not.toMatch(/every claim is backed/);
    expect(r.stdout).toMatch(/not verified/);
  });

  it("fails --apply when rows were left out", () => {
    run("The delay is 100 milliseconds [E1].\n\nThe delay is written in the code [E1].");
    const r = apply(judge().slice(0, 1));
    expect(r.ok).toBe(false);
    expect(r.unadjudicated).toEqual(["C2"]);
  });

  it("fails --apply when no answer is there to compare with", () => {
    run();
    const rows = judge();
    rmSync(join(dir, "ANSWER.md"));
    expect(apply(rows).ok).toBe(false);
  });

  it("past the cap: check --strict fails, check warns, and apply counts them", () => {
    run(Array.from({ length: VERIFY_MAX + 2 }, (_, i) => `- The delay is 100 milliseconds in case ${i} [E1].`).join("\n"));
    expect(apply(judge())).toMatchObject({ beyondCap: 2 });
    expect(gate().warnings.join()).toMatch(/2 of 42 .* never judged/);
    expect(gate().ok).toBe(true);
    expect(gate({ strict: true }).ok).toBe(false);
    runVerify(dir, { maxVerify: 100 });
    apply(judge());
    expect(gate({ strict: true }).ok).toBe(true);
  });
});

describe("short claims are claims", () => {
  const uncited = (text: string) => claimCoverage(text, []).uncited;

  it("counts a short sentence", () => {
    expect(uncited("It retries forever.\n\nIt deletes all files.")).toHaveLength(2);
    expect(uncited("- It never retries\n- No limit applies")).toHaveLength(2);
    expect(checkText("The delay doubles with each attempt [E1].\n\nIt deletes all files.").ok).toBe(false);
  });

  it("leaves lead-ins, questions, labels, headers and code alone", () => {
    const text = "In short:\n\n**Why it matters**\n\nWhat happens next?\n\nSummary\n\n`retry()`\n\n| Option name | What it does |\n|---|---|\n| `a` | b |\n";
    expect(uncited(text)).toEqual([]);
  });

  it("lists a short uncited claim in the verify worklist", () => {
    put("evidence.json", [item("E1", "delay = 100 ms")]);
    put("ANSWER.md", "It deletes all files.");
    expect(runVerify(dir).uncitedClaims.map((c) => c.claim)).toEqual(["It deletes all files."]);
  });

  it("sees a short sentence after the last citation", () => {
    expect(checkText("The delay doubles with each attempt [E1]. It deletes all files.").warnings.join()).toMatch(/after their last citation/);
  });

  function checkText(answer: string) {
    put("evidence.json", [item("E1", "delay = 100 ms")]);
    put("ANSWER.md", answer);
    return checkRun(dir, { strict: true });
  }
});

describe("evidence that cannot be checked is said", () => {
  it("fails on an unreadable meta.json", () => {
    run();
    put("meta.json", "{");
    expect(checkRun(dir).errors.join()).toMatch(/meta.json is unreadable/);
  });

  it("fails on an unreadable plan of a doc run", () => {
    put("evidence.json", [item("E1", "delay = 100 ms")]);
    put("DOC.md", "The delay is 100 milliseconds [E1].");
    put("DOC.plan.json", "{");
    expect(checkRun(dir).ok).toBe(false);
  });

  it("does not print a bare success when the excerpts were not compared", () => {
    run();
    put("meta.json", { question: "q", repo: "r", sources: ["code"], builtAt: "2020-01-01T00:00:00Z", commit: "abc1234", repoDir: join(dir, "gone") });
    expect(formatCheckReport(checkRun(dir), dir)).toMatch(/NOT compared with their source/);
  });

  it("warns when the answer is older than the evidence beside it", () => {
    run();
    put("meta.json", { question: "q", repo: "r", sources: ["web"], builtAt: "2026-01-02T00:00:00Z" });
    utimesSync(join(dir, "ANSWER.md"), new Date("2026-01-01"), new Date("2026-01-01"));
    expect(checkRun(dir).warnings.join()).toMatch(/older than the evidence/);
  });
});

it("the documented flow passes end to end", async () => {
  const lib = resolve("tests/fixtures/sample-lib");
  expect((await cli("ask", "--repo", lib, "--sources", "code", "--q", "retry backoff", "--out", dir)).code).toBe(0);
  put("ANSWER.md", "The delay grows with each attempt [E1].\n\n## Unknowns\n\nWhether it honours Retry-After.\n");
  expect((await cli("check", "--run", dir, "--strict")).code).toBe(0);
  expect((await cli("verify", "--run", dir)).code).toBe(0);
  put("verdicts.json", { pairs: judge() });
  expect((await cli("verify", "--run", dir, "--apply", "verdicts.json")).code).toBe(0);
  expect((await cli("check", "--run", dir, "--strict", "--semantic")).code).toBe(0);
});
