import { describe, expect, it } from "vitest";
// @ts-expect-error — plain ESM shared with evals/run.mjs, no declaration file.
import { fold, judge, PATIENCE } from "../evals/canary.mjs";

describe("judge", () => {
  it("calls a repository that is gone a drift", () => {
    // 2026-12-15 and 2026-12-21, under a green run: how git reports a 404.
    const said = "git clone failed for https://github.com/a/b.git\nfatal: could not read Username for 'https://github.com': terminal prompts disabled";
    expect(judge(false, said)).toBe("drift");
  });

  it("calls a case that answered without the expected evidence a drift", () => {
    expect(judge(false, "Built without the tree-sitter grammars")).toBe("drift");
    expect(judge(false)).toBe("drift");
  });

  it("does not call an outage a drift", () => {
    for (const said of [
      "fatal: unable to access 'https://github.com/a/b.git/': Could not resolve host: github.com",
      "fatal: unable to access 'https://github.com/a/b.git/': The requested URL returned error: 503",
      "ask ETIMEDOUT",
      "GitHub search rate-limited (keyless ~10/min).",
      "GitHub issue search unavailable (status 502).",
      "GitHub issue search unavailable (no answer from the host: offline, or it is down).",
    ]) {
      expect(judge(false, said), said).toBe("unreachable");
    }
  });

  it("is not moved by a note when the case passed", () => {
    expect(judge(true, "GitHub search rate-limited")).toBe("ok");
  });
});

describe("fold", () => {
  const run = (verdict: string) => [{ id: "vite", verdict, why: "HTTP 503" }];

  it("is red at once on drift, and names it", () => {
    expect(fold(undefined, run("drift"))).toMatchObject({ red: true, findings: ["vite: HTTP 503"] });
  });

  it("stays green through an outage until it has lasted", () => {
    let state: { red: boolean; findings: string[] } | undefined;
    for (let i = 1; i < PATIENCE; i++) {
      state = fold(state, run("unreachable"));
      expect(state!.red, `run ${i}`).toBe(false);
    }
    state = fold(state, run("unreachable"));
    expect(state).toMatchObject({ red: true, findings: [`vite: no answer for ${PATIENCE} runs in a row (HTTP 503)`] });
  });

  it("starts the count again once the case answers", () => {
    const silent = fold(undefined, run("unreachable"));
    expect(fold(fold(silent, run("ok")), run("unreachable")).missed).toEqual({ vite: 1 });
  });
});
