import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AskOptions } from "../src/types.js";

// The docker tier against a stand-in for Qdrant and Ollama: collections live in
// a map, and a search returns the first points of the collection it is asked of.
describe("docker tier", () => {
  const collections = new Map<string, { payload: unknown }[]>();
  let embedded: string[] = [];
  let srv: Server;
  let root: string;
  let ask: typeof import("../src/ask.js");
  let check: typeof import("../src/check.js");

  beforeAll(async () => {
    srv = createServer((q, r) => {
      let body = "";
      q.on("data", (c) => (body += c));
      q.on("end", () => {
        const url = q.url!;
        const json = body ? JSON.parse(body) : {};
        const name = /collections\/([^/?]+)/.exec(url)?.[1] ?? "";
        let out: unknown = {};
        if (url.startsWith("/api/embed")) {
          const input: string[] = [json.input].flat();
          embedded.push(...input);
          out = { embeddings: input.map((t) => [t.length, 1]) };
        } else if (url.includes("/points/search")) out = { result: (collections.get(name) ?? []).slice(0, 3).map((p) => ({ score: 1, payload: p.payload })) };
        else if (url.includes("/points")) collections.get(name)!.push(...json.points);
        else if (q.method === "DELETE") collections.delete(name);
        else if (q.method === "PUT") collections.set(name, []);
        else if (collections.has(name)) out = { result: { status: "green" } };
        else if (name) r.statusCode = 404;
        r.end(JSON.stringify(out));
      });
    });
    await new Promise<void>((ok) => srv.listen(0, "127.0.0.1", ok));
    const base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
    vi.stubEnv("ULTRADOC_QDRANT", base);
    vi.stubEnv("ULTRADOC_OLLAMA", base);
    vi.stubEnv("GIT_CONFIG_GLOBAL", "/dev/null");
    vi.resetModules(); // both are read when the module loads
    ask = await import("../src/ask.js");
    check = await import("../src/check.js");
    root = mkdtempSync(join(tmpdir(), "ud-qdrant-"));
  });
  afterAll(() => {
    srv.close();
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  const options = (repo: string, out: string): AskOptions => ({
    repo,
    question: "why does it wait",
    sources: ["code"],
    semantic: true,
    semanticTier: "docker",
    webEngine: "auto",
    perSource: 6,
    json: false,
    refresh: false,
    out,
  });
  const repoWith = (name: string, code: string, file = "a.ts"): string => {
    const dir = join(root, name);
    execFileSync("git", ["init", "-q", dir]);
    writeFileSync(join(dir, file), code);
    execFileSync("git", ["-C", dir, "add", "."]);
    execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "x"]);
    return dir;
  };

  it("gives excerpts that check finds again in the source", async () => {
    const body = Array.from({ length: 58 }, (_, i) => `  const value${i} = computeSomething(${i}, "a fairly long line of code");`);
    const dir = repoWith("long", `export function retryAll() {\n${body.join("\n")}\n}\n`);
    const out = join(root, "long-out");
    const res = await ask.runAsk(options(dir, out));
    expect(res.evidence.some((e) => e.meta?.semantic)).toBe(true);
    writeFileSync(join(out, "ANSWER.md"), "It waits a rather long while before it goes on [E1].\n");
    expect(check.checkRun(out).errors).toEqual([]);
  });

  it("keeps the trees of one repository apart", async () => {
    const first = repoWith("one/lib", "export function firstWay() {\n  return 1;\n}\n");
    const second = repoWith("two/lib", "export function secondWay() {\n  return 2;\n}\n", "b.ts");
    const titles = async (dir: string) => {
      const { evidence } = await ask.runAsk(options(dir, join(root, "apart-out")));
      return evidence.filter((e) => e.meta?.semantic).map((e) => e.snippet);
    };
    await titles(first);
    await titles(second);
    expect((await titles(first)).join("\n")).toContain("firstWay");
  });

  it("builds the collection once for the questions asked together", async () => {
    const dir = repoWith("together", "export function together() {\n  return 1;\n}\n");
    embedded = [];
    await Promise.all(["x", "y", "z"].map((n) => ask.runAsk(options(dir, join(root, `together-${n}`)))));
    expect(embedded.filter((t) => t.includes("together()"))).toHaveLength(1);
  });
});
