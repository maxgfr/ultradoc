import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { run } from "../../src/cli.js";

class ExitSignal extends Error {
  constructor(public code: number) {
    super(`exit:${code}`);
  }
}

export interface CliResult {
  stdout: string;
  stderr: string;
  code: number;
}

/** Run a command in-process. A rejection reads as the entry point prints it: `ultradoc: <message>`, exit 1. */
export async function cli(...argv: string[]): Promise<CliResult> {
  const out: string[] = [];
  const err: string[] = [];
  const { write: writeOut } = process.stdout;
  const { write: writeErr } = process.stderr;
  const { exit } = process;
  let code = 0;
  process.stdout.write = ((chunk: unknown) => out.push(String(chunk)) > 0) as typeof process.stdout.write;
  process.stderr.write = ((chunk: unknown) => err.push(String(chunk)) > 0) as typeof process.stderr.write;
  process.exit = ((c?: number) => {
    throw new ExitSignal(c ?? 0);
  }) as typeof process.exit;
  try {
    await run(argv);
  } catch (e) {
    code = e instanceof ExitSignal ? e.code : 1;
    if (!(e instanceof ExitSignal)) err.push(`ultradoc: ${(e as Error).message}\n`);
  } finally {
    process.stdout.write = writeOut;
    process.stderr.write = writeErr;
    process.exit = exit;
  }
  return { stdout: out.join(""), stderr: err.join(""), code };
}

/** A committed git repository holding `files`. */
export function gitRepo(dir: string, files: Record<string, string>): string {
  mkdirSync(dir, { recursive: true });
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(join(dir, name, ".."), { recursive: true });
    writeFileSync(join(dir, name), text);
  }
  // No global config: a fixture must not depend on, or sign with, the developer's.
  const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" };
  const git = (...args: string[]) => execFileSync("git", ["-C", dir, "-c", "user.email=t@example.com", "-c", "user.name=T", ...args], { stdio: "pipe", env });
  git("init", "-q");
  git("add", "-A");
  git("commit", "-q", "-m", "init");
  return dir;
}

/** Put an executable `name` first on PATH. */
export function stubCommand(bin: string, name: string, script: string): void {
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, name), `#!/bin/sh\n${script}\n`);
  chmodSync(join(bin, name), 0o755);
  if (!process.env.PATH!.startsWith(bin + delimiter)) process.env.PATH = bin + delimiter + process.env.PATH;
}
