import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildContext } from "../src/ask.js";
import { resetScanCache } from "../src/index/scan.js";
import { semanticSearch } from "../src/index/semantic/index.js";

// The endpoint tier against a stand-in server whose "model" puts a text about a
// delay on one axis and any other on another. A second model swaps the axes.
describe("endpoint tier", () => {
  let srv: Server;
  let dir: string;
  let swapped: boolean;
  let texts: string[];

  beforeEach(async () => {
    swapped = false;
    texts = [];
    srv = createServer((q, r) => {
      let body = "";
      q.on("data", (c) => (body += c));
      q.on("end", () => {
        const input: string[] = body ? [JSON.parse(body).input ?? JSON.parse(body).texts].flat() : [];
        texts.push(...input);
        const vectors = input.map((t) => (/delay/i.test(t) !== swapped ? [9, 0, 1] : [0, 9, 1]));
        r.end(JSON.stringify({ vectors, embeddings: vectors, data: vectors.map((embedding, index) => ({ index, embedding })) }));
      });
    });
    await new Promise<void>((ok) => srv.listen(0, "127.0.0.1", ok));
    vi.stubEnv("CODEINDEX_EMBED_ENDPOINT", `http://127.0.0.1:${(srv.address() as AddressInfo).port}`);
    dir = mkdtempSync(join(tmpdir(), "ud-endpoint-"));
    writeFileSync(join(dir, "a.ts"), "export function computeDelay() {\n  return 1;\n}\n");
    writeFileSync(join(dir, "b.ts"), "export function paint() {\n  return 2;\n}\n");
  });
  afterEach(() => {
    srv.close();
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  });

  const contextFor = (question: string) => {
    const options = { sources: ["code" as const], semantic: true, semanticTier: "endpoint" as const, webEngine: "auto" as const, json: false, refresh: false };
    return buildContext({ ...options, repo: dir, question, perSource: 1 });
  };
  const search = async (question: string) => {
    resetScanCache(); // a question is a process of its own
    return (await semanticSearch(await contextFor(question))).items;
  };

  it("does not compare a question with the vectors of another model", async () => {
    expect((await search("delay")).map((i) => i.ref)).toEqual(["a.ts"]);
    swapped = true;
    expect((await search("delay")).map((i) => i.ref)).toEqual(["a.ts"]);
  });

  it("follows the edits of a local folder, embedding only what changed", async () => {
    await search("delay");
    await new Promise((ok) => setTimeout(ok, 20)); // the edit is later than the index
    writeFileSync(join(dir, "a.ts"), `${"\n".repeat(30)}export function computeNothing() {\n  return 1;\n}\n`);
    writeFileSync(join(dir, "c.ts"), "export function delayAll() {\n  return 3;\n}\n");
    texts = [];
    expect((await search("delay")).map((i) => i.ref)).toEqual(["c.ts"]);
    expect(texts.join("\n")).not.toContain("paint");
  });

  it("embeds a repository once for the questions asked together", async () => {
    const ctx = await contextFor("");
    const ask = (question: string) => semanticSearch({ ...ctx, options: { ...ctx.options, question } });
    const found = await Promise.all([ask("delay"), ask("the delay"), ask("delay again")]);
    expect(found.map((r) => r.items.map((i) => i.ref))).toEqual([["a.ts"], ["a.ts"], ["a.ts"]]);
    expect(texts.filter((t) => t.includes("paint"))).toHaveLength(1);
  });
});
