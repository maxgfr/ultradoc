import { join, resolve } from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { warmGrammars } from "./vendor/codeindex-engine.mjs";
import { VERSION } from "./types.js";
import type { AskOptions, SourceKind, SemanticTier, WebEngine, DossierMeta, EvidenceItem } from "./types.js";
import { WEB_ENGINES } from "./types.js";
import { runAsk, runSingleSource, buildContext } from "./ask.js";
import { runDoc } from "./doc.js";
import { appendToRun, assertDossierDir, renderEvidenceMarkdown, writeDossier } from "./dossier.js";
import { refuseUserinfo, targetRepo, withoutUserinfo } from "./clone.js";
import { checkRun, formatCheckReport } from "./check.js";
import { runVerify, applyVerdicts, formatVerifyReport, VERIFY_MAX } from "./verify.js";
import { webFetchUrls } from "./sources/web.js";
import { DEFAULT_SOURCES, parseSourceList } from "./sources/kinds.js";
import { assignIds } from "./dossier.js";
import { semanticControl, firecrawlControl, pullStaticModel, hasStaticModel, modelPath } from "./index/semantic/index.js";
import { symbolEvidence } from "./index/symbols.js";
import { traceEvidence, type TraceBudget } from "./trace.js";
import { assertOverviewFile, ensureOverview } from "./overview.js";
import { cacheStatus, cleanRepoCache, formatCacheStatus } from "./cache.js";
import { PHASES, emitOrchestration, listPhasesFor } from "./orchestrate.js";
import { runStdioServer, startHttpServer, type CommandArgs, type ParsedArgs, parseArgs, UsageError } from "./engine.js";
import { ultradocAdapter } from "./mcp/adapter.js";

export const HELP = `ultradoc v${VERSION}
Answer ultra-precise questions about an open-source project from its real source
code, issues, PRs, docs and the web — grounded retrieval, not the model's memory.

Usage:
  ultradoc ask --repo <url|path> --q "<question>" [options]
  ultradoc code|issues|prs|docs|releases|history|discussions|so --repo <url|path> --q "<question>" [options]
  ultradoc web  --repo <url|path> [--q "<question>"] [--web-engine <e>] [--url <u,...>]
  ultradoc symbol --repo <url|path> --name <symbol> [--package <p>]
  ultradoc trace --repo <url|path> (--q "<question>" | --name <symbol>) [--out <dir>] [--json]
  ultradoc overview --repo <url|path> [--out <file>] [--refresh]
  ultradoc doc  --repo <url|path> [--package <p>] [--sources <list>] [--out <dir>]
  ultradoc index --repo <url|path> [--semantic] [--refresh]
  ultradoc check --run <dossier-dir> [--strict] [--coverage-min <0..1>] [--semantic [--allow-unverified]] [--answer <file>]
  ultradoc verify --run <dossier-dir> [--apply <verdicts.json>] [--answer <file>] [--max-verify <n>]
  ultradoc orchestrate --run <dossier-dir> [--phase drill|verify|doc] [--eco] [--list]
  ultradoc semantic up|down|status|pull
  ultradoc firecrawl up|down|status
  ultradoc cache status [--json] | cache clean (--all | --repo <url|path>)
  ultradoc mcp [--transport stdio|http] [--port <n>] [--bind <addr>] [--repo <url|path>]

Commands:
  ask        Retrieve from all selected sources and write an evidence dossier.
  code       Drill into code search only (prints evidence; --run adds it to a run).
  issues     Drill into related issues.       prs   Drill into related PRs.
  docs       Drill into documentation.        so    Drill into StackOverflow.
  releases   Drill into release notes + changelog ("when was X added?").
  history    Drill into git history (pickaxe: "when/why did X change?").
  discussions  Drill into GitHub Discussions (needs the gh CLI).
  web        Discover + fetch web pages (keyless: SearXNG → DuckDuckGo → host web search).
  symbol     Resolve ONE declaration: its definition (real body), every call
             site with the caller it sits in, and where else it is mentioned.
             Use it for "where is X used / who calls X / is X dead" — lexical
             search answers those badly, since the name also appears in prose,
             imports and unrelated identifiers.
  trace      Resolve a question/symbol, follow implementation callers, and
             reserve evidence for test calls. Reports traversal budgets and
             citation-ready excerpts; --out persists a normal evidence dossier.
  overview   Generate (once) a cached markdown digest of the repo — packages,
             layout, public API, docs map — to answer follow-up questions
             without re-indexing. Reused while the commit is unchanged.
  doc        Generate a GROUNDED reference doc: a deterministic outline +
             one dossier per section + a DOC.todo worklist to fill into DOC.md
             (cited, then validated by 'check'). Persists under .ultradoc/doc/.
  index      Build/refresh the structural index for a repo and print stats.
  check      Validate ANSWER.md (or a doc run's DOC.md) against a dossier's
             evidence.json: every citation must resolve AND enough claims must be
             cited (--strict requires all; --coverage-min tunes the threshold).
             --semantic also gates on verify's verdicts and FAILS when no
             VERIFY.json exists (--allow-unverified downgrades to a warning).
  verify     Emit a claim↔evidence worklist for adversarial support-checking,
             then (--apply <verdicts.json>) gate on claims that are refuted,
             unsupported or not judged. A verdict counts only for the claim text
             and evidence it was given on.
  orchestrate  Emit the run's multi-agent orchestration from its CURRENT
             worklists (drill-plan.json, VERIFY.todo.json, DOC.plan.json):
             the agents/<role>.md dispatch contracts any host's subagents can
             run + a sequential RUNBOOK.md, plus — optionally, for Claude
             Code's Workflow tool — one launchable <phase>.workflow.mjs per
             ready phase, under <RUN>/orchestration/. Subagents RETURN
             fragments; the folds (verdicts.json, ANSWER.md/DOC.md) stay with
             the orchestrator.
  semantic   Manage the optional vector backends. 'pull' fetches the local
             static model (~21 MB, once per machine) so --semantic works with
             NO container; 'up|down|status' drive the Docker stack (Qdrant +
             Ollama + SearXNG), which embeds real code/doc content and is the
             strongest tier — select it with --semantic-tier docker.
  firecrawl  Manage the optional self-hosted Firecrawl stack (compose profile
             'extract', keyless). When it is up, every fetched page (docs URL,
             web result) is cleaned into main-content markdown instead of being
             regex-stripped; when it is down, extraction silently falls back.
  cache      Inspect (status) or clear (clean) the persistent clone/index cache.
             A clone goes with the runs and answers kept under its .ultradoc/.
             A folder ultradoc did not clone is never removed.
  mcp        Serve ultradoc over the Model Context Protocol, so any MCP client
             (Claude Code, Codex, OpenCode, Cursor…) calls it as typed tools
             instead of shelling out: ultradoc_search, ultradoc_read,
             ultradoc_symbol, ultradoc_fetch, ultradoc_ask, ultradoc_check…
             Speaks stdio by default; --transport http serves JSON-RPC over
             POST /mcp on loopback.

Options:
  --repo <url|path>    Any git URL or a local checkout              (required)
                       A user and password in the URL go to git alone, never
                       to an argument, the dossier or the output
  --q, --question <s>  The question to answer                       (required for ask/drill)
  --sources <list>     code,issues,prs,docs,releases,history,discussions,web,so
                                                     (default: code,issues,prs,docs)
  --ref <branch>       Branch/tag/commit to clone                   (default: default branch)
  --package <p>        Monorepo: scope code/docs retrieval to one workspace
                       package (name like @scope/web, short name, or dir)
  --docs-url <url>     Official docs page to fetch + ground against
  --web-engine <e>     auto | searxng | ddg | host | firecrawl      (default: auto)
                       'host' = use the agent's built-in web search ('claude'
                       is a deprecated alias); 'firecrawl' is explicit-only
  --firecrawl <url>    Firecrawl base URL for page extraction, or 'off'
                                              (default: $ULTRADOC_FIRECRAWL or
                                               http://localhost:3002)
  --url <u,...>        For 'web': specific page(s) to fetch + ground
  --name <symbol>      For 'symbol': the declaration to resolve (Class/method
                       also works, e.g. --name HttpClient/request)
  --per-source <n>     Max evidence items kept per source           (default: 6)
  --max-depth <n>      For trace: caller hops, 0..4                 (default: 2)
  --max-symbols <n>    For trace: symbol queries explored, 1..20     (default: 6)
  --max-evidence <n>   For trace: evidence items, 1..100             (default: 18)
  --max-chars <n>      For trace: total snippet characters, 1..200000 (default: 20000)
  --out <dir>          Dossier output dir   (default: <clone>/.ultradoc/runs/<id>)
  --run <dir>          For 'check'/'verify': the dossier dir to validate (also --out)
                       For a drill (code, issues, symbol, web, trace…): add what
                       it finds to that run, under ids the answer can cite. The
                       run's --package applies, and another one is refused
  --answer <file>      For 'check'/'verify': answer file to validate inside --run
                                       (default: ANSWER.md, else DOC.md)
  --max-verify <n>     For 'verify': cap how many claim↔evidence pairs to emit  (default: 40)
                       Pairs past it stay unjudged, which 'check --semantic
                       --strict' refuses
  --phase <name>       For 'orchestrate': emit one phase only — drill | verify | doc
                       (exit 2 when its worklist does not exist yet)
  --eco                For 'orchestrate': emit only RUNBOOK.md + agents/*.md — the
                       explicit sequential low-token path (no workflow scripts)
  --list               For 'orchestrate': print the phases + readiness as JSON
  --strict             For 'check': require EVERY claim to be cited (coverage 100%)
  --coverage-min <r>   For 'check': min fraction of claims that must cite [0..1] (default: 0.7)
  --semantic           Add vector retrieval to the lexical tier (falls back if absent)
  --semantic-tier <t>  auto | static | endpoint | docker | off       (default: auto)
                       auto tries endpoint → static → docker, i.e. the backends
                       needing no infrastructure first
  --refresh            Force re-clone and re-index
  --json               Machine-readable output
  --transport <t>      For 'mcp': stdio | http                        (default: stdio)
  --port <n>           For 'mcp --transport http': listen port        (default: 7337)
  --bind <addr>        For 'mcp --transport http': listen address     (default: 127.0.0.1)
                       Non-loopback is refused unless --allow-remote
  --allow-origin <o,…> For 'mcp --transport http': extra browser Origins to accept
                       (loopback origins are always accepted)
  --allow-remote       For 'mcp --transport http': permit a non-loopback --bind.
                       The server clones arbitrary git URLs and reads local files
  --allow-write        For 'mcp': also expose the destructive ultradoc_cache_clean
  --max-response-bytes <n>  For 'mcp': withhold a tool result larger than this
                                                              (default: 1000000)
  -h, --help           Show this help
  -v, --version        Show version

Grounding:
  'ask' writes EVIDENCE.md + evidence.json. Write your answer to ANSWER.md in the
  same folder, citing evidence ids like [E1]. Then run:
    ultradoc check --run <dossier-dir>
  It fails if any citation does not resolve to retrieved evidence, or if too much
  prose is uncited — the mechanical guard against answering from memory.

Exit codes:
  0  done; for 'check' and 'verify --apply', the gate passed. A source that could
     not be reached is named in the notes (with --json, a drill's go to stderr).
  1  the gate did not pass, a value is wrong, or nothing could be retrieved from
  2  an option the command does not take, or an 'orchestrate' phase not ready

Environment (all optional, keyless by default):
  GITHUB_TOKEN               Raise the GitHub REST rate limit on the keyless fallback.
  GITLAB_TOKEN               Read private GitLab projects / lift limits (PRIVATE-TOKEN).
  ULTRADOC_CACHE_DIR         Override the clone/index cache root (persistent per-user).
  ULTRADOC_EXTDOCS_TTL_HOURS Fetched-page cache freshness before refetch (default 168).
  ULTRADOC_FIRECRAWL         Firecrawl base URL, or 'off' (default http://localhost:3002).
  ULTRADOC_FIRECRAWL_KEY     Bearer token — only for Firecrawl Cloud; self-hosted is keyless.
  ULTRADOC_MAX_FILES, …      Raise index/scan/retrieval caps (see references).
`;

export const COMMANDS = new Set([
  "ask",
  "code",
  "issues",
  "prs",
  "docs",
  "releases",
  "history",
  "discussions",
  "so",
  "web",
  "symbol",
  "trace",
  "overview",
  "doc",
  "index",
  "check",
  "verify",
  "orchestrate",
  "semantic",
  "firecrawl",
  "cache",
  "mcp",
]);
export const VALUE_FLAGS = new Set([
  "repo",
  "q",
  "question",
  "sources",
  "ref",
  "docs-url",
  "web-engine",
  "firecrawl",
  "url",
  "per-source",
  "out",
  "run",
  "package",
  "apply",
  "max-verify",
  "answer",
  "coverage-min",
  "phase",
  "name",
  "max-depth",
  "max-symbols",
  "max-evidence",
  "max-chars",
  "semantic-tier",
  // `mcp` only.
  "transport",
  "port",
  "bind",
  "allow-origin",
  "max-response-bytes",
]);
export const BOOL_FLAGS = new Set(["semantic", "json", "refresh", "strict", "all", "allow-unverified", "eco", "list", "allow-remote", "allow-write"]);

/** Flags every retrieval command reads. */
const RETRIEVAL = [
  "repo",
  "q",
  "question",
  "ref",
  "package",
  "docs-url",
  "web-engine",
  "firecrawl",
  "per-source",
  "semantic",
  "semantic-tier",
  "refresh",
  "json",
  "out",
];
const DRILL = [...RETRIEVAL, "run"];

/**
 * The flags each command reads. One it does not read is refused before anything
 * is done: `index --out x` used to write elsewhere and report success.
 */
export const COMMAND_FLAGS: Record<string, string[]> = {
  ask: [...RETRIEVAL, "sources"],
  code: DRILL,
  issues: DRILL,
  prs: DRILL,
  docs: DRILL,
  releases: DRILL,
  history: DRILL,
  discussions: DRILL,
  so: DRILL,
  web: [...DRILL, "url"],
  symbol: [...DRILL, "name"],
  trace: [...DRILL, "name", "max-depth", "max-symbols", "max-evidence", "max-chars"],
  overview: ["repo", "ref", "package", "refresh", "json", "out"],
  doc: [...RETRIEVAL.filter((f) => f !== "q" && f !== "question"), "sources"],
  index: ["repo", "ref", "package", "semantic", "refresh", "json"],
  check: ["run", "out", "strict", "coverage-min", "semantic", "allow-unverified", "answer", "json"],
  verify: ["run", "out", "apply", "answer", "max-verify", "json"],
  orchestrate: ["run", "out", "phase", "eco", "list"],
  semantic: ["refresh"],
  firecrawl: [],
  cache: ["all", "repo", "json"],
  mcp: ["repo", "transport", "port", "bind", "allow-origin", "allow-remote", "allow-write", "max-response-bytes"],
};

function fail(message: string, code = 1): never {
  process.stderr.write(`ultradoc: ${withoutUserinfo(message)}\n`);
  process.exit(code);
}

function oneOf<T extends string>(name: string, value: string, allowed: readonly T[]): T {
  if (!(allowed as readonly string[]).includes(value)) {
    fail(`invalid --${name} "${value}" (expected: ${allowed.join(", ")})`);
  }
  return value as T;
}

// `--web-engine claude` is the pre-rename spelling of `host`: still accepted (so
// existing scripts keep working), mapped to `host`, with a one-line deprecation note.
function parseWebEngine(value: string): WebEngine {
  if (value === "claude") {
    process.stderr.write("ultradoc: --web-engine claude is deprecated; use --web-engine host (same behaviour).\n");
    return "host";
  }
  return oneOf<WebEngine>("web-engine", value, WEB_ENGINES);
}

/** One parsed invocation — this repo's name for the engine's CommandArgs. */
type Parsed = CommandArgs;

/**
 * Parse this CLI's argv against its own flag tables.
 *
 * The validating loop is the engine's as of webindex v1.15.0 — it was the same
 * code in every skill here. What stays local is what is genuinely ultradoc's:
 * the tables above, what help and version PRINT, and the exit policy. The
 * engine throws UsageError rather than exiting, so the exit code is decided
 * here alongside the rest of it.
 */
export function parseCli(argv: string[]): Parsed {
  let parsed: ParsedArgs;
  try {
    parsed = parseArgs(argv, { commands: COMMANDS, valueFlags: VALUE_FLAGS, boolFlags: BOOL_FLAGS, commandFlags: COMMAND_FLAGS });
  } catch (e) {
    if (!(e instanceof UsageError)) throw e;
    fail(e.message, /does not apply to/.test(e.message) ? 2 : 1);
  }
  if (parsed.kind === "help") {
    process.stdout.write(HELP);
    process.exit(0);
  }
  if (parsed.kind === "version") {
    process.stdout.write(`${VERSION}\n`);
    process.exit(0);
  }
  return parsed;
}

function parseSources(s: string): SourceKind[] {
  const { sources, error } = parseSourceList(s.split(","), "--sources");
  if (error || !sources) fail(error ?? "--sources resolved to nothing");
  return sources;
}

function buildAskOptions(p: Parsed, opts: { requireQuestion?: boolean } = {}): AskOptions {
  const repo = p.values.repo;
  if (!repo) fail("missing --repo <url|path>");
  for (const option of ["docs-url", "url"]) refuseUserinfo(`--${option}`, p.values[option]);
  const question = p.values.q ?? p.values.question ?? "";
  if (opts.requireQuestion !== false && !question) fail('missing --q "<question>"');

  const sources = p.values.sources ? parseSources(p.values.sources) : DEFAULT_SOURCES;
  const perSource = p.values["per-source"] ? Number(p.values["per-source"]) : 6;
  if (!Number.isFinite(perSource) || perSource <= 0) fail("invalid --per-source");
  const webEngine = parseWebEngine(p.values["web-engine"] ?? "auto");
  const semanticTier = oneOf<SemanticTier>("semantic-tier", p.values["semantic-tier"] ?? "auto", ["auto", "static", "endpoint", "docker", "off"]);

  return {
    repo,
    question,
    sources,
    ref: p.values.ref,
    docsUrl: p.values["docs-url"],
    pkg: p.values.package,
    out: p.values.out ? resolve(p.values.out) : undefined,
    semantic: p.bools.has("semantic"),
    semanticTier,
    webEngine,
    firecrawl: p.values.firecrawl,
    perSource,
    json: p.bools.has("json"),
    refresh: p.bools.has("refresh"),
  };
}

// Render single-source drill-down evidence (no dossier written).
// How many retrieval notes `ask` echoes in its summary before deferring the
// rest to EVIDENCE.md, which always lists them all.
const NOTES_SHOWN = 5;

/**
 * A drill's output.
 *
 * With `--out` it persists a real dossier, so what the drill found becomes
 * citable; the flag used to be accepted and silently dropped, which is the
 * behaviour this family refuses everywhere else (`--limt 5` ran the whole
 * search with the default budget and reported success). With `--run` it adds to
 * the dossier an answer is being written from. Without either, nothing is
 * written and the header says so — a drill's `[E#]` ids belong to no run.
 */
function printEvidence(p: Parsed, evidence: Parameters<typeof renderEvidenceMarkdown>[0], meta: DossierMeta): void {
  const out = p.values.out;
  const items = p.values.run ? addToRun(p, evidence, meta) : evidence;
  if (p.bools.has("json")) {
    // The array has no room for the notes, and without them a search that
    // failed reads as one that found nothing.
    for (const note of meta.notes) process.stderr.write(`ultradoc: note: ${note}\n`);
    if (out) process.stderr.write(`ultradoc: ${evidence.length} evidence item(s) → ${writeDossier(out, evidence, meta).dir}\n`);
    process.stdout.write(JSON.stringify(items, null, 2) + "\n");
    return;
  }
  if (p.values.run) {
    process.stdout.write(renderEvidenceMarkdown(items, meta) + "\n");
    return;
  }
  if (out) {
    const paths = writeDossier(out, evidence, meta);
    process.stdout.write(`ultradoc: ${evidence.length} evidence item(s) → ${paths.dir}\n`);
    process.stdout.write(`  read ${paths.evidenceMd}, write ANSWER.md there (cite [E#]), then:\n`);
    process.stdout.write(`  ultradoc check --run ${paths.dir}\n`);
    return;
  }
  process.stdout.write(renderEvidenceMarkdown(evidence, meta, false) + "\n");
}

/**
 * Settle where a drill's evidence goes, before it retrieves anything. A run that
 * was scoped to a package scopes its drills: evidence from elsewhere would sit
 * in it under that package's name.
 */
function drillTarget(p: Parsed): Parsed {
  if (p.values.out) {
    if (p.values.run) fail("--run adds to an existing dossier and --out writes a new one: pass one of them");
    const out = resolve(p.values.out);
    assertDossierDir(out);
    return { ...p, values: { ...p.values, out } };
  }
  if (!p.values.run || p.values.package) return p;
  let pkg: unknown;
  try {
    pkg = JSON.parse(readFileSync(join(resolve(p.values.run), "meta.json"), "utf8")).pkg;
  } catch {
    return p; // appendToRun says what is wrong with the run
  }
  if (typeof pkg !== "string") return p;
  process.stderr.write(`ultradoc: limited to package ${pkg}, like the run\n`);
  return { ...p, values: { ...p.values, package: pkg } };
}

/** Fold a drill into the run named by `--run`, and return its items under that run's ids. */
function addToRun(p: Parsed, evidence: EvidenceItem[], meta: DossierMeta): EvidenceItem[] {
  const dir = resolve(p.values.run!);
  const { items, added } = appendToRun(dir, evidence, meta);
  process.stderr.write(`ultradoc: ${added} evidence item(s) added to ${dir}, ${items.length - added} already there; cite the ids printed here.\n`);
  return items;
}

// Commands that index the repo — i.e. that extract symbols. Only these pay for
// the grammar warm-up; `check`/`verify`/`cache`/`semantic` re-read an existing
// dossier or manage state and must never trigger the ~22 MB grammar pull.
const INDEXING_COMMANDS = new Set([
  "trace",
  "ask",
  "code",
  "issues",
  "prs",
  "docs",
  "releases",
  "history",
  "discussions",
  "so",
  "web",
  "symbol",
  "overview",
  "doc",
  "index",
]);

export async function run(argv: string[] = process.argv.slice(2)): Promise<void> {
  const parsed = parseCli(argv);
  const p = COMMAND_FLAGS[parsed.command]?.includes("run") && INDEXING_COMMANDS.has(parsed.command) ? drillTarget(parsed) : parsed;

  // Load the tree-sitter grammars once, up front — the only async step; the
  // index pipeline stays synchronous and parses against the warmed grammars.
  // Without this the engine's AST tier can never engage and every symbol
  // ultradoc cites comes from the regex extractors, which miss methods nested
  // in classes entirely. First run on a fresh machine pulls the wasm into the
  // shared cache; offline ⇒ regex fallback, announced rather than silent.
  if (p.command && INDEXING_COMMANDS.has(p.command)) await warmGrammars({ label: "ultradoc" });

  switch (p.command) {
    case "ask": {
      const opts = buildAskOptions(p);
      const r = await runAsk(opts);
      if (opts.json) {
        process.stdout.write(JSON.stringify({ dir: r.dir, meta: r.meta }, null, 2) + "\n");
        return;
      }
      const bySource = r.meta.sources.map((s) => `${s}: ${r.evidence.filter((e) => e.source === s).length}`);
      // Print the notes themselves, not just how many there are: they report
      // what the run could not reach, and a bare count is a footnote nobody
      // follows. Capped so a noisy run can't bury the dossier path.
      const shown = r.meta.notes.slice(0, NOTES_SHOWN);
      const lines = [
        `ultradoc: ${r.evidence.length} evidence item(s) for "${opts.question}"`,
        `  repo:     ${r.meta.repo}${r.meta.commit ? ` @ ${r.meta.commit}` : ""} (${r.meta.host})`,
        `  sources:  ${bySource.join(" · ")}`,
        ...(shown.length ? [`  notes:    ${shown.join("\n            ")}`] : []),
        ...(r.meta.notes.length > shown.length ? [`            +${r.meta.notes.length - shown.length} more (see EVIDENCE.md)`] : []),
        `  dossier:  ${r.dir}`,
        `  next:     read ${r.paths.evidenceMd}, write ANSWER.md (cite [E#]), then:`,
        `            ultradoc check --run ${r.dir}`,
      ];
      process.stderr.write(lines.join("\n") + "\n");
      return;
    }

    case "code":
    case "issues":
    case "prs":
    case "docs":
    case "releases":
    case "history":
    case "discussions":
    case "so": {
      const kindMap: Record<string, SourceKind> = {
        code: "code",
        issues: "issue",
        prs: "pr",
        docs: "docs",
        releases: "release",
        history: "history",
        discussions: "discussion",
        so: "so",
      };
      const kind = kindMap[p.command]!;
      const opts = buildAskOptions(p);
      const { ctx, evidence, notes } = await runSingleSource(opts, kind);
      const meta: DossierMeta = {
        question: opts.question,
        repo: ctx.repoRef.raw,
        host: ctx.repoRef.host,
        ref: opts.ref,
        commit: ctx.index.commit,
        pkg: ctx.scopePkg?.name,
        // Carried so a dossier written with --out can be re-validated against
        // the pinned clone, exactly like an `ask` run. Without it `check` warns
        // that it cannot re-check the cited snippets and passes anyway.
        repoDir: ctx.repoDir,
        sources: [kind],
        semantic: opts.semantic,
        evidenceCount: evidence.length,
        builtAt: new Date().toISOString(),
        notes,
      };
      printEvidence(p, evidence, meta);
      return;
    }

    case "trace": {
      const opts = buildAskOptions({ ...p, values: { ...p.values, q: p.values.q ?? p.values.question ?? p.values.name ?? "" } });
      const asked: Partial<TraceBudget> = {};
      for (const [flag, key] of [
        ["max-depth", "maxDepth"],
        ["max-symbols", "maxSymbols"],
        ["max-evidence", "maxEvidence"],
        ["max-chars", "maxChars"],
      ] as const) {
        if (p.values[flag] !== undefined) asked[key] = Number(p.values[flag]);
      }
      const ctx = await buildContext({ ...opts, sources: ["code"], semantic: false });
      const result = traceEvidence(ctx, p.values.name, asked);
      const meta: DossierMeta = {
        question: opts.question,
        repo: ctx.repoRef.raw,
        host: ctx.repoRef.host,
        ref: opts.ref,
        commit: ctx.index.commit,
        pkg: ctx.scopePkg?.name,
        repoDir: ctx.repoDir,
        sources: ["code"],
        semantic: false,
        evidenceCount: result.evidence.length,
        builtAt: new Date().toISOString(),
        notes: [
          ...result.notes,
          `Trace budget: ${JSON.stringify(result.budget)}; visited ${result.visited.length} symbol(s), ${result.characters} snippet characters.`,
        ],
      };
      if (p.values.run) result.evidence = addToRun(p, result.evidence, meta);
      if (opts.out) writeDossier(opts.out, result.evidence, meta);
      if (opts.json) process.stdout.write(JSON.stringify(result, null, 2) + "\n");
      else if (opts.out) process.stdout.write(`ultradoc trace: ${result.evidence.length} evidence item(s) → ${opts.out}\n`);
      else process.stdout.write(renderEvidenceMarkdown(result.evidence, meta, !!p.values.run) + "\n");
      return;
    }

    case "symbol": {
      const name = p.values.name;
      if (!name) fail("missing --name <symbol> (e.g. --name retryRequest)");
      // The question is the symbol: this drill resolves declarations and call
      // sites from the index, it does not run a lexical query.
      const opts = buildAskOptions({ ...p, values: { ...p.values, q: name } });
      const ctx = await buildContext(opts);
      const { items, notes } = symbolEvidence(ctx, name);
      const evidence = assignIds([{ source: "code", items, notes }]);
      const meta: DossierMeta = {
        question: `symbol: ${name}`,
        repo: ctx.repoRef.raw,
        host: ctx.repoRef.host,
        ref: opts.ref,
        commit: ctx.index.commit,
        pkg: ctx.scopePkg?.name,
        // Carried so a dossier written with --out can be re-validated against
        // the pinned clone, exactly like an `ask` run.
        repoDir: ctx.repoDir,
        sources: ["code"],
        semantic: false,
        evidenceCount: evidence.length,
        builtAt: new Date().toISOString(),
        notes,
      };
      printEvidence(p, evidence, meta);
      return;
    }

    case "web": {
      const opts = buildAskOptions(p, { requireQuestion: !p.values.url });
      if (p.values.url) {
        const urls = p.values.url
          .split(",")
          .map((u) => u.trim())
          .filter(Boolean);
        const q = opts.question || urls.join(" ");
        const { items, notes } = await webFetchUrls(urls, q, opts.perSource, { firecrawl: opts.firecrawl });
        const evidence = assignIds([{ source: "web", items, notes }]);
        const meta: DossierMeta = {
          question: q,
          repo: targetRepo(opts.repo).raw,
          host: "web",
          sources: ["web"],
          semantic: false,
          evidenceCount: evidence.length,
          builtAt: new Date().toISOString(),
          notes,
        };
        printEvidence(p, evidence, meta);
        return;
      }
      const { ctx, evidence, notes } = await runSingleSource(opts, "web");
      const meta: DossierMeta = {
        question: opts.question,
        repo: ctx.repoRef.raw,
        host: ctx.repoRef.host,
        ref: opts.ref,
        commit: ctx.index.commit,
        pkg: ctx.scopePkg?.name,
        // Carried so a dossier written with --out can be re-validated against
        // the pinned clone, exactly like an `ask` run.
        repoDir: ctx.repoDir,
        sources: ["web"],
        semantic: opts.semantic,
        evidenceCount: evidence.length,
        builtAt: new Date().toISOString(),
        notes,
      };
      printEvidence(p, evidence, meta);
      return;
    }

    case "overview": {
      const opts = buildAskOptions(p, { requireQuestion: false });
      if (opts.out) assertOverviewFile(opts.out);
      const ctx = await buildContext(opts);
      const r = ensureOverview(ctx.index, ctx.repoRef, ctx.repoDir, {
        refresh: opts.refresh,
        out: opts.out,
      });
      if (opts.json) {
        process.stdout.write(
          JSON.stringify(
            {
              path: r.path,
              cached: r.cached,
              commit: ctx.index.commit,
              packages: ctx.index.packages,
              fileCount: ctx.index.fileCount,
            },
            null,
            2,
          ) + "\n",
        );
        return;
      }
      const lines = [
        `ultradoc: overview ${r.cached ? "reused (commit unchanged)" : "generated"} for ${ctx.repoRef.raw}${ctx.index.commit ? ` @ ${ctx.index.commit}` : ""}`,
        ...(ctx.index.packages.length ? [`  packages: ${ctx.index.packages.length} workspace package(s) — scope questions with --package`] : []),
        `  file:     ${r.path}`,
        `  next:     read it to navigate the repo; ground answers via 'ultradoc ask'.`,
      ];
      process.stderr.write(lines.join("\n") + "\n");
      return;
    }

    case "doc": {
      const opts = buildAskOptions(p, { requireQuestion: false });
      // Only override per-section sources when --sources was given explicitly;
      // otherwise each section keeps its natural defaults (code/docs).
      const sourcesOverride = p.values.sources ? parseSources(p.values.sources) : undefined;
      const r = await runDoc(opts, { sourcesOverride });
      if (opts.json) {
        process.stdout.write(JSON.stringify({ dir: r.dir, plan: r.plan }, null, 2) + "\n");
        return;
      }
      const lines = [
        `ultradoc: doc scaffold — ${r.plan.sections.length} section(s), ${r.evidence.length} evidence item(s)`,
        `  repo:     ${r.plan.repo}${r.plan.commit ? ` @ ${r.plan.commit}` : ""}${r.plan.pkg ? ` · package: ${r.plan.pkg}` : ""}`,
        `  sections: ${r.plan.sections.map((s) => s.title).join(" · ")}`,
        `  dir:      ${r.dir}`,
        `  next:     read ${r.paths.todoMd} + EVIDENCE.md, write DOC.md (cite [E#]), then:`,
        `            ultradoc check --run ${r.dir}`,
      ];
      process.stderr.write(lines.join("\n") + "\n");
      return;
    }

    case "index": {
      const opts = buildAskOptions(p, { requireQuestion: false });
      const ctx = await buildContext(opts);
      const langs = Object.entries(ctx.index.languages)
        .sort((a, b) => b[1] - a[1])
        .slice(0, 8)
        .map(([k, v]) => `${k}:${v}`);
      if (opts.json) {
        process.stdout.write(
          JSON.stringify(
            {
              repo: ctx.repoRef.raw,
              dir: ctx.repoDir,
              commit: ctx.index.commit,
              fileCount: ctx.index.fileCount,
              symbols: ctx.index.symbols.length,
              docFiles: ctx.index.docFiles.length,
              configFiles: ctx.index.configFiles.length,
              docsRoot: ctx.index.docsRoot,
              docsUrl: ctx.index.docsUrl,
              packages: ctx.index.packages,
              languages: ctx.index.languages,
              stats: ctx.index.stats,
            },
            null,
            2,
          ) + "\n",
        );
        return;
      }
      const st = ctx.index.stats;
      const truncated = st?.truncated ? ` · ⚠ truncated at ${ctx.index.fileCount} files (raise ULTRADOC_MAX_FILES)` : "";
      const lines = [
        `ultradoc: indexed ${ctx.repoRef.raw}${ctx.index.commit ? ` @ ${ctx.index.commit}` : ""}`,
        `  path:     ${ctx.repoDir}`,
        `  files:    ${ctx.index.fileCount} · symbols: ${ctx.index.symbols.length} · docs: ${ctx.index.docFiles.length} · config: ${ctx.index.configFiles.length}${truncated}`,
        `  langs:    ${langs.join(" · ")}`,
        ...(ctx.index.docsRoot ? [`  docsRoot: ${ctx.index.docsRoot}/`] : []),
        ...(ctx.index.docsUrl ? [`  docsUrl:  ${ctx.index.docsUrl} (auto-discovered)`] : []),
        ...(ctx.index.packages.length
          ? [
              `  packages: ${ctx.index.packages
                .slice(0, 8)
                .map((x) => x.name)
                .join(" · ")}${ctx.index.packages.length > 8 ? ` · +${ctx.index.packages.length - 8} more` : ""}`,
            ]
          : []),
      ];
      process.stderr.write(lines.join("\n") + "\n");
      return;
    }

    case "check": {
      const dir = p.values.run ?? p.values.out;
      if (!dir) fail("missing --run <dossier-dir>");
      let coverageMin: number | undefined;
      if (p.values["coverage-min"] !== undefined) {
        coverageMin = Number(p.values["coverage-min"]);
        if (!Number.isFinite(coverageMin) || coverageMin < 0 || coverageMin > 1) fail("invalid --coverage-min (expected a number in [0,1])");
      }
      const res = checkRun(resolve(dir), {
        semantic: p.bools.has("semantic"),
        answerFile: p.values.answer,
        strict: p.bools.has("strict"),
        coverageMin,
        allowUnverified: p.bools.has("allow-unverified"),
      });
      if (p.bools.has("json")) process.stdout.write(JSON.stringify(res, null, 2) + "\n");
      else process.stdout.write(formatCheckReport(res, resolve(dir)) + "\n");
      if (!res.ok) process.exit(1);
      return;
    }

    case "verify": {
      const dir = p.values.run ?? p.values.out;
      if (!dir) fail("missing --run <dossier-dir>");
      const rdir = resolve(dir);
      if (p.values.apply) {
        // A relative verdicts path resolves against the run dir (where the
        // verdicts file lives), not the process cwd; absolute paths pass through.
        const result = applyVerdicts(rdir, resolve(rdir, p.values.apply), { answerFile: p.values.answer });
        if (p.bools.has("json")) process.stdout.write(JSON.stringify(result, null, 2) + "\n");
        else process.stdout.write(formatVerifyReport(result) + "\n");
        if (!result.ok) process.exit(1);
        return;
      }
      const maxVerify = p.values["max-verify"] ? Number(p.values["max-verify"]) : VERIFY_MAX;
      if (!Number.isFinite(maxVerify) || maxVerify <= 0) fail("invalid --max-verify");
      const wl = runVerify(rdir, { maxVerify, answerFile: p.values.answer });
      if (p.bools.has("json")) {
        process.stdout.write(JSON.stringify(wl, null, 2) + "\n");
        return;
      }
      process.stderr.write(
        `ultradoc: ${wl.pairs.length}${wl.total > wl.pairs.length ? ` of ${wl.total}` : ""} claim↔evidence pair(s)${wl.total > wl.pairs.length ? ` (capped; --max-verify ${wl.total} judges them all)` : ""} → ${rdir}/VERIFY.md & VERIFY.todo.json\n` +
          `  adjudicate each verdict, save as verdicts.json, then: ultradoc verify --apply verdicts.json --run ${rdir}\n`,
      );
      return;
    }

    case "orchestrate": {
      // Family invariant: missing --run / unknown phase / not-ready phase exit 2,
      // and the error names the exact engine command that produces the worklist.
      const dir = p.values.run ?? p.values.out;
      if (!dir) {
        process.stderr.write("ultradoc orchestrate: --run <dir> is required (the run dir holding the worklists).\n");
        process.exit(2);
      }
      const engineAbs = realpathSync(fileURLToPath(import.meta.url));
      if (p.bools.has("list")) {
        if (!existsSync(dir)) {
          process.stderr.write(`ultradoc orchestrate: run dir not found: ${dir}.\n`);
          process.exit(2);
        }
        process.stdout.write(JSON.stringify({ phases: listPhasesFor(resolve(dir), engineAbs) }, null, 2) + "\n");
        return;
      }
      const res = emitOrchestration(resolve(dir), engineAbs, {
        phase: p.values.phase,
        eco: p.bools.has("eco"),
      });
      if (res.exitCode !== 0) {
        for (const e of res.errors) process.stderr.write(`ultradoc orchestrate: ${e}\n`);
        process.exit(res.exitCode);
      }
      process.stdout.write("ultradoc orchestrate: generated\n");
      for (const w of res.written) process.stdout.write(`  ${w}\n`);
      for (const n of res.notices) process.stderr.write(`ultradoc orchestrate: note — ${n}\n`);
      const workflows = res.written.filter((w) => w.endsWith(".workflow.mjs"));
      if (workflows.length) {
        const orchDir = join(resolve(dir), "orchestration");
        process.stdout.write("\n");
        process.stdout.write(
          `Next: dispatch one subagent per batch with your host's subagent tool, each following its contract in ${join(orchDir, "agents")}/<role>.md` +
            ` (single agent / no subagents: re-run with --eco and follow ${join(orchDir, "RUNBOOK.md")} sequentially).\n`,
        );
        process.stdout.write("Optional — Claude Code: launch the emitted workflow with the Workflow tool for one-call parallel fan-out:\n");
        for (const w of workflows) process.stdout.write(`  Workflow({ scriptPath: ${JSON.stringify(w)} })\n`);
        process.stdout.write(
          "Either way, fold the returned fragments yourself (verdicts.json / ANSWER.md / DOC.md) and run the phase's gate (see RUNBOOK.md) — you stay the sole writer.\n",
        );
      } else {
        process.stdout.write(`Follow ${join(resolve(dir), "orchestration", "RUNBOOK.md")} sequentially (the eco path).\n`);
        // Surface the valid phase names once, so a scripted caller can discover them without --help.
        if (p.values.phase === undefined && !p.bools.has("eco")) {
          process.stderr.write(`ultradoc orchestrate: no ready phase — phases are ${PHASES.join(", ")} (see --list).\n`);
        }
      }
      return;
    }

    case "semantic": {
      const action = p.positional[0] ?? "status";
      // `pull` fetches the local static model — the tier that needs no Docker
      // at all — so it is not part of the compose lifecycle.
      if (action === "pull") {
        const r = await pullStaticModel({ force: p.bools.has("refresh") });
        process.stdout.write(r.message + "\n");
        if (!r.ok) process.exit(1);
        return;
      }
      const r = semanticControl(action);
      process.stdout.write(r.message + "\n");
      // `status` also reports the keyless tier, which the compose stack knows
      // nothing about: "no services running" must not read as "no semantic".
      if (action === "status") {
        process.stdout.write(
          hasStaticModel()
            ? `\n  local static model: ready at ${modelPath()} — \`--semantic\` works with no container.\n`
            : `\n  local static model: not pulled — \`ultradoc semantic pull\` enables \`--semantic\` with no container.\n`,
        );
      }
      if (r.code !== 0) process.exit(r.code);
      return;
    }

    case "firecrawl": {
      // The extraction stack lives in its own compose profile ('extract'), so
      // `semantic up` stays cheap and this one is opted into deliberately.
      const r = firecrawlControl(p.positional[0] ?? "status");
      process.stdout.write(r.message + "\n");
      if (r.code !== 0) process.exit(r.code);
      return;
    }

    case "cache": {
      const action = p.positional[0] ?? "status";
      if (action === "status") {
        const s = cacheStatus();
        if (p.bools.has("json")) process.stdout.write(JSON.stringify(s, null, 2) + "\n");
        else process.stdout.write(formatCacheStatus(s) + "\n");
        return;
      }
      if (action === "clean") {
        if (!p.bools.has("all") && !p.values.repo) fail("cache clean needs --all or --repo <url|path>");
        const { removed, kept } = cleanRepoCache({ all: p.bools.has("all"), repo: p.values.repo });
        process.stdout.write(`ultradoc: removed ${removed.length} cached repo(s)${removed.length ? ": " + removed.join(", ") : ""}\n`);
        if (kept.length) process.stdout.write(`ultradoc: left in place, not a clone made by ultradoc: ${kept.join(", ")}\n`);
        return;
      }
      fail(`unknown cache action "${action}" (use: status | clean)`);
      return;
    }

    case "mcp": {
      const transport = oneOf("transport", p.values.transport ?? "stdio", ["stdio", "http"]);
      const maxResponseBytes = p.values["max-response-bytes"] ? Number(p.values["max-response-bytes"]) : undefined;
      if (maxResponseBytes !== undefined && (!Number.isFinite(maxResponseBytes) || maxResponseBytes <= 0)) fail("invalid --max-response-bytes");
      const options = {
        // A default repo makes `repo` optional on every tool, for a server
        // dedicated to one project.
        defaultRepo: p.values.repo,
        allowWrite: p.bools.has("allow-write"),
        maxResponseBytes,
      };

      if (transport === "stdio") {
        // Nothing is written to stdout here: from this point stdout carries
        // JSON-RPC frames only, and runStdioServer guards that.
        await runStdioServer(ultradocAdapter(options), options);
        return;
      }

      const port = p.values.port ? Number(p.values.port) : 7337;
      if (!Number.isInteger(port) || port < 0 || port > 65535) fail("invalid --port");
      const allowOrigin = p.values["allow-origin"]
        ? p.values["allow-origin"]
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean)
        : undefined;
      let running: Awaited<ReturnType<typeof startHttpServer>>;
      try {
        running = await startHttpServer(ultradocAdapter(options), {
          ...options,
          port,
          bind: p.values.bind,
          allowOrigin,
          allowRemote: p.bools.has("allow-remote"),
        });
      } catch (e) {
        fail((e as Error).message);
      }
      // stderr, not stdout: an HTTP server's stdout is not a protocol stream,
      // but keeping the two transports identical here means no one has to
      // remember which is which.
      process.stderr.write(`ultradoc: MCP server listening on ${running.url}\n`);
      process.stderr.write(`  tools:  ${running.server.listening ? "ready" : "starting"} · ${options.allowWrite ? "read/write" : "read-only"}\n`);
      process.stderr.write(`  connect any MCP client to ${running.url}, e.g.:\n`);
      process.stderr.write(`    Claude Code: claude mcp add --transport http ultradoc ${running.url}\n`);
      process.stderr.write(`    Codex:       codex mcp add ultradoc --url ${running.url}\n`);
      process.stderr.write(`    OpenCode:    opencode mcp add ultradoc --url ${running.url}\n`);
      for (const sig of ["SIGINT", "SIGTERM"] as const) {
        process.once(sig, () => {
          void running.close().then(() => process.exit(0));
        });
      }
      // Resolve only when the server stops, so `run()` doesn't return while it
      // is still listening.
      await new Promise<void>((resolve) => running.server.once("close", resolve));
      return;
    }
  }
}

// Only run when invoked directly (node scripts/ultradoc.mjs), not when imported
// by tests. Compare realpaths: Node canonicalizes import.meta.url but leaves
// process.argv[1] as-typed, so on a symlinked path (e.g. macOS /tmp →
// /private/tmp, or a globally-linked skill folder) a raw URL compare silently
// fails and main() never runs. Realpath both sides, then fall back to the URL
// compare.
// Deliberately NOT the engine's `isInvokedDirectly`, and renamed so the two
// cannot be confused: that one matches argv[1]'s basename against the
// configured brand, which is right for a binary on PATH. This compares resolved
// realpaths, which is what keeps a symlinked checkout from auto-running under
// vitest. Renaming is this repo's documented answer to a homonym.
function invokedAsThisModule(): boolean {
  const argv1 = process.argv[1];
  if (argv1 === undefined) return false;
  const modulePath = fileURLToPath(import.meta.url);
  try {
    if (realpathSync(argv1) === realpathSync(modulePath)) return true;
  } catch {
    /* a path may be virtual — fall through */
  }
  return import.meta.url === pathToFileURL(argv1).href;
}

if (invokedAsThisModule()) {
  run().catch((e) => fail((e as Error).message));
}
