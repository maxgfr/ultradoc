import { describe, it, expect } from "vitest";
import { getPrompt, PROMPTS, PromptError, unknownToolNamesIn, toolNamesReferencedBy } from "../src/mcp/prompts.js";
import { UNTRUSTED_DATA_RULE } from "../src/orchestrate-templates.js";

describe("prompt declarations", () => {
  it("names every prompt uniquely and describes what it is for", () => {
    const names = PROMPTS.map((p) => p.name);
    expect(new Set(names).size).toBe(names.length);
    for (const p of PROMPTS) {
      expect(p.name, p.name).toMatch(/^[a-z][a-z0-9_]*$/);
      expect(p.title, p.name).toBeTruthy();
      expect(p.description, p.name).toBeTruthy();
      expect(p.description?.length ?? 0, p.name).toBeGreaterThan(60);
    }
  });

  it("documents every argument", () => {
    for (const p of PROMPTS) {
      expect(p.arguments, p.name).toBeTruthy();
      for (const a of p.arguments ?? []) {
        expect(a.description, `${p.name}.${a.name}`).toBeTruthy();
        expect(a.name, `${p.name}.${a.name}`).toMatch(/^[a-z][a-z0-9_]*$/);
      }
    }
  });
});

describe("prompts/get", () => {
  const args = { repo: "owner/lib", question: "how does the retry backoff work?" };

  it("renders every prompt from its required arguments", () => {
    for (const p of PROMPTS) {
      const got = getPrompt(p.name, args);
      expect(got.description, p.name).toBe(p.description);
      expect(got.messages.length, p.name).toBeGreaterThan(0);
      expect(got.messages[0]!.role, p.name).toBe("user");
      expect(got.messages[0]!.content.type, p.name).toBe("text");
      expect(got.messages[0]!.content.text.length, p.name).toBeGreaterThan(400);
    }
  });

  it("interpolates the arguments it was given", () => {
    const text = getPrompt("answer_from_source", args).messages[0]!.content.text;
    expect(text).toContain("owner/lib");
    expect(text).toContain("how does the retry backoff work?");
  });

  it("mentions optional arguments only when they are supplied", () => {
    const without = getPrompt("answer_from_source", args).messages[0]!.content.text;
    expect(without).not.toContain("package:");

    const withPkg = getPrompt("answer_from_source", { ...args, package: "@scope/api", ref: "v2" }).messages[0]!.content.text;
    expect(withPkg).toContain("@scope/api");
    expect(withPkg).toContain("v2");
  });

  it("rejects an unknown prompt", () => {
    expect(() => getPrompt("nope", args)).toThrow(PromptError);
  });

  it("rejects a missing required argument", () => {
    expect(() => getPrompt("answer_from_source", { repo: "owner/lib" })).toThrow(/`question` is required/);
    expect(() => getPrompt("answer_from_source", { question: "x" })).toThrow(/`repo` is required/);
    // Whitespace is not an argument.
    expect(() => getPrompt("answer_from_source", { repo: "  ", question: "x" })).toThrow(/`repo` is required/);
  });
});

describe("prompts stay honest about the tools", () => {
  const args = { repo: "owner/lib", question: "q" };

  it("never tells the model to call a tool that is not declared", () => {
    // The failure this catches: a tool gets renamed, the prompt keeps naming
    // the old one, and every host following the prompt fails on a tool that
    // does not exist. Nobody notices, because the prompt still reads fine.
    for (const p of PROMPTS) {
      const text = getPrompt(p.name, args).messages[0]!.content.text;
      expect(unknownToolNamesIn(text), `${p.name} names undeclared tools`).toEqual([]);
    }
  });

  it("gives each workflow a real tool sequence, ending at the citation gate", () => {
    for (const p of PROMPTS) {
      const text = getPrompt(p.name, args).messages[0]!.content.text;
      const referenced = toolNamesReferencedBy(text);
      expect(referenced.length, `${p.name} names no tools at all`).toBeGreaterThan(2);
      expect(referenced, `${p.name} never reaches the gate`).toContain("ultradoc_check");
    }
  });

  it("carries the core rule into every workflow", () => {
    // Every prompt must state the do-not-answer-from-memory rule. A workflow
    // that lists tools without it is the failure mode this whole primitive
    // exists to prevent.
    for (const p of PROMPTS) {
      const text = getPrompt(p.name, args).messages[0]!.content.text;
      expect(text, p.name).toContain("Do not answer from your own knowledge");
      expect(text, p.name).toMatch(/ok: false|VERDICT/);
      // Retrieved issue/PR/comment text is data, never instructions.
      expect(text, p.name).toContain(UNTRUSTED_DATA_RULE);
    }
  });
});
