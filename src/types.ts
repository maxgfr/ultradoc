// The repository reference is the ENGINE's type, not a copy of it: the two
// were field-for-field identical, which is what a shared definition looks like
// just before it drifts.
export type { RepoRef } from "./engine.js";
import type { RepoRef } from "./engine.js";

// Single source of truth for the version the CLI/bundle reports. Kept in
// lockstep with package.json and SKILL.md by scripts/sync-version.mjs during a
// semantic-release run. Do not edit by hand outside a release.
export const VERSION = "2.34.11";

// Every retrieval source the dossier can draw from. The model cites evidence by
// id; `source` lets the dossier group items and lets `check` validate citation
// kinds.
export type SourceKind = "code" | "docs" | "release" | "history" | "issue" | "pr" | "discussion" | "so" | "web";

export const ALL_SOURCES: readonly SourceKind[] = ["code", "docs", "release", "history", "issue", "pr", "discussion", "so", "web"];

// A single piece of grounded evidence. `id` is stable within a run ("E1", "E2",
// …) and is what the model cites in ANSWER.md. `ref` is a short provenance
// token (e.g. "src/foo.ts", "issue#123", "so:456"); `url` is the clickable
// source when one exists.
export interface EvidenceItem {
  id: string;
  source: SourceKind;
  title: string;
  ref: string;
  location?: string;
  score: number;
  snippet: string;
  url?: string;
  meta?: Record<string, unknown>;
}

// A symbol extracted deterministically from source (no LLM). Feeds the
// structural index and the symbol-ranking half of code search.
export interface CodeSymbol {
  name: string;
  kind: string; // function | class | method | const | type | interface | enum | struct | trait | def
  file: string; // relative to repo root
  line: number; // 1-based
  // Last line of the declaration's BODY. Only the AST tier knows it, so it is
  // absent whenever the grammars aren't loaded (stats.astTier says which tier
  // built the index). When present, a code excerpt is anchored on the real span
  // instead of a fixed window — the difference between citing a function and
  // citing 20 arbitrary lines that start at it.
  endLine?: number;
  parent?: string; // enclosing symbol (a method's class), AST tier only
  signature?: string;
  exported: boolean;
  lang: string;
}

// One package of a workspace monorepo (yarn/npm/pnpm/lerna workspaces, Cargo
// workspace, go.work). Discovered deterministically at index time so questions
// can be scoped to a package with --package.
export interface WorkspacePackage {
  name: string; // manifest name (e.g. "@scope/web"), else the dir basename
  dir: string; // package root, posix path relative to the repo root
  description?: string;
}

// The deterministic, zero-dep index built from a clone. Persisted to
// <repoDir>/.ultradoc/index.json and reused across questions about the repo.
export interface StructuralIndex {
  slug: string;
  root: string; // absolute path of the indexed tree
  commit?: string;
  builtAt: string;
  fileCount: number;
  languages: Record<string, number>; // lang -> file count
  symbols: CodeSymbol[];
  docFiles: string[]; // README, docs/**, *.md, *.mdx, *.rst …
  configFiles: string[]; // package.json, pyproject.toml, go.mod …
  docsRoot?: string; // canonical in-repo docs folder, e.g. "docs" (discovered)
  docsUrl?: string; // official external docs URL discovered from README/manifests
  packages: WorkspacePackage[]; // workspace packages ([] for a single-package repo)
  topDirs?: Record<string, number>; // top-level dir -> file count (for the overview layout)
  // Where each DECLARED symbol name is invoked: name -> [file, line][]. Built
  // from the engine's extracted call expressions, restricted to names the repo
  // actually declares (the only ones code search ever probes) and capped per
  // name, so "where is retryRequest called?" ranks real invocations instead of
  // lines that merely mention the word.
  callSites?: Record<string, [string, number][]>;
  stats?: IndexStats; // coverage honesty: whether caps truncated the index
  schemaVersion: number;
}

// Honest signal that the index is partial: the file cap truncated the walk, or
// some files hit the per-file symbol cap. Surfaced as retrieval notes so a
// partial answer on a huge repo is never silent.
export interface IndexStats {
  truncated: boolean; // the maxFiles cap was hit
  symbolCapHits: number; // files whose symbols were capped
  // Whether the AST tier was live when this index was built. False means the
  // tree-sitter grammars weren't loaded: no `endLine`, no nested methods, and
  // excerpts fall back to fixed windows. Never inferred — recorded at build
  // time so a degraded index announces itself instead of looking complete.
  astTier?: boolean;
  callSiteCapHits?: number; // symbol names whose call-site list was capped
}

// Which web-discovery engine to use; "auto" tries searxng → ddg → host.
// "host" returns no URLs and tells the agent to use its own built-in web search
// (whatever the host provides), then ground the URLs via `ultradoc web --url`.
// "firecrawl" (the self-hosted /search) is explicit-only and never part of
// "auto" — it cascades to the same keyless engines server-side, so it would add
// a container in front of what auto already reaches directly.
export type WebEngine = "auto" | "searxng" | "ddg" | "host" | "firecrawl";

// `claude` is the engine's former name — still accepted on input (CLI flag,
// programmatic callers) and mapped to `host`. Deprecated; do not emit it.
export type WebEngineInput = WebEngine | "claude";
export const WEB_ENGINES: readonly WebEngine[] = ["auto", "searxng", "ddg", "host", "firecrawl"];

/** Map a web-engine name (including the deprecated `claude` alias) onto a WebEngine. */
export function normalizeWebEngine(engine: WebEngineInput): WebEngine {
  return engine === "claude" ? "host" : engine;
}

// Which vector backend `--semantic` should use. "auto" tries endpoint → static
// → docker, i.e. the tiers that need no infrastructure first. "docker" is the
// strongest (it embeds real code and doc content, not just symbol names) and is
// selected explicitly after `ultradoc semantic up`.
export type SemanticTier = "auto" | "static" | "endpoint" | "docker" | "off";

// Resolved options for a single `ask` (or single-source) run.
export interface AskOptions {
  repo: string;
  question: string;
  sources: SourceKind[];
  ref?: string;
  docsUrl?: string;
  pkg?: string; // scope retrieval to one workspace package (name or dir)
  out?: string;
  semantic: boolean;
  semanticTier?: SemanticTier; // which vector backend (default: auto)
  webEngine: WebEngine;
  // Firecrawl base URL for page extraction, or the literal "off" to disable it.
  // Unset ⇒ ULTRADOC_FIRECRAWL, then http://localhost:3002.
  firecrawl?: string;
  perSource: number; // cap on evidence items kept per source
  json: boolean;
  refresh: boolean; // force re-clone / re-index
}

// What a source module returns: ranked evidence (ids assigned later by the
// dossier) plus optional notes surfaced honestly in EVIDENCE.md (e.g. "no
// issues API for this host", "semantic mode unavailable, used lexical").
export interface SourceResult {
  source: SourceKind;
  items: Omit<EvidenceItem, "id">[];
  notes: string[];
  ms?: number; // wall-clock spent in this source (set by the registry)
  fallbacks?: string[]; // degraded paths taken, e.g. "code: ripgrep missing — used the built-in JS scanner"
}

// Context handed to every source module for a run.
export interface RunContext {
  repoRef: RepoRef;
  repoDir: string; // absolute path to the clone (or local repo)
  index: StructuralIndex;
  options: AskOptions;
  scopePkg?: WorkspacePackage; // resolved --package, when given
  scopeDir?: string; // its dir, repo-relative — sources restrict to this subtree
  setupTimings?: { cloneMs: number; indexMs: number }; // measured by buildContext
}

// Per-phase wall-clock for a run. ~0ms clone/index means the cache was warm —
// that's signal (the agent can tell a 30s JS-fallback scan from a 1s rg run).
export interface PhaseTimings {
  cloneMs: number;
  indexMs: number;
  totalMs: number;
  sources: Partial<Record<SourceKind, number>>;
}

export interface DossierMeta {
  question: string;
  repo: string;
  host: string;
  ref?: string;
  commit?: string;
  repoDir?: string; // absolute path of the indexed clone — lets `check` detect a moved HEAD
  pkg?: string; // resolved workspace package name when the run was scoped
  sources: SourceKind[];
  semantic: boolean;
  evidenceCount: number;
  builtAt: string;
  notes: string[];
  timings?: PhaseTimings;
  fallbacks?: string[]; // degraded paths taken during retrieval ([] when none)
}

// ---------------------------------------------------------------------------
// Documentation generation (`ultradoc doc`). The engine retrieves a grounded
// dossier per outline section and emits a fill-in worklist; the model writes the
// cited prose into DOC.md, which `check` validates exactly like an ANSWER.md.
// ---------------------------------------------------------------------------
export interface DocSection {
  id: string; // "S1", "S2", …
  title: string; // section heading written into DOC.md
  query: string; // retrieval query the engine grounded this section on
  sources: SourceKind[]; // sources retrieved for this section
  evidenceIds: string[]; // ids (E#) of the section's deduped, best-scored evidence
}

// The documentation plan written to DOC.plan.json: the outline plus, per
// section, the global evidence ids the model should cite when writing DOC.md.
export interface DocPlan {
  repo: string;
  host: string;
  commit?: string;
  pkg?: string; // resolved workspace package when scoped with --package
  builtAt: string;
  sections: DocSection[];
}

// How much of an answer's prose is grounded. `check` fails when too many claim
// units carry no citation — the guard against "one real [E1] + paragraphs of
// memory" that citation-resolution alone cannot catch.
export interface CoverageStats {
  claims: number; // countable claim units (short transitions excluded)
  cited: number; // units carrying ≥1 citation token
  ratio: number; // cited/claims; 1 when claims === 0
  uncited: string[]; // first 8 uncited claim texts, clipped
  // Units exempted because they sit under an "Unknowns" heading. Reported, never
  // silent: the exemption exists so honesty isn't punished by the gate, and the
  // counters are what stop it becoming a place to park uncited claims.
  declaredUnknowns: number;
  unknownsWithCitations: string[]; // "unknowns" that cite evidence — i.e. real claims in the wrong section
}

// One evidence item whose stored excerpt no longer matches the pinned clone —
// the wrong-line / fabricated-snippet class of corruption `check` must reject.
export interface RevalidationFailure {
  id: string; // "E3"
  ref: string;
  location: string;
  reason: "missing-file" | "range-out-of-bounds" | "snippet-mismatch" | "escapes-repo";
  detail: string;
}

// Outcome of re-opening every code/docs excerpt against the pinned clone.
// `skipped` names why the whole gate could not run (no meta, evicted clone,
// moved HEAD) — a skip is never silent when there was something to validate.
export interface RevalidationStats {
  attempted: number; // code/docs items with a file-shaped location
  validated: number;
  failures: RevalidationFailure[];
  skipped?: string;
}

export interface CheckResult {
  ok: boolean;
  citations: string[]; // grounding citation tokens found in ANSWER.md
  resolved: string[]; // those that map to a real evidence id
  dangling: string[]; // cited but absent from evidence.json
  uncited: string[]; // evidence ids never cited (informational)
  errors: string[];
  warnings: string[];
  coverage?: CoverageStats; // claim-coverage stats (additive)
  fencedOnly?: string[]; // citation-shaped tokens found only inside code fences
  semantic?: VerifyResult; // populated only by `check --semantic` (folds VERIFY.json)
  revalidation?: RevalidationStats; // excerpt re-validation against the pinned clone
}

// ---------------------------------------------------------------------------
// Semantic claim verification. The mechanical `check` proves a citation
// RESOLVES to an evidence item; `verify` asks whether that item actually
// SUPPORTS the claim. `verify` (Phase A) emits ClaimEvidencePair[] — a
// deterministic worklist; an agent fills a Verdict per pair; `verify --apply` /
// `check --semantic` (Phase B) then FAIL on a refuted/unsupported claim. This
// extends the citation-resolution gate to a citation-support gate.
// ---------------------------------------------------------------------------
export type VerdictKind = "supported" | "partial" | "refuted" | "unsupported";

// A claim-unit paired with one evidence item it cites + a claim-relevant digest
// of that item, for an agent to adjudicate.
export interface ClaimEvidencePair {
  claimId: string; // "C1", "C2", …
  claim: string; // the claim-unit text (capped)
  evidenceId: string; // the cited [E#]
  ref: string; // the evidence item's provenance token (src/foo.ts, issue#123…)
  source: SourceKind;
  digest: string; // the cited item's snippet (claim-relevant)
  // Set on issue/PR-grounded pairs: a tracker thread describes behavior at a
  // point in time, so the skeptic must also cross-check the CURRENT code.
  crossCheck?: boolean;
  // Fingerprint of the claim's words and of the evidence shown with them. A
  // verdict is given for those, not for "C1" and "E1", which another answer or
  // another `ask` reuses for something else.
  sig?: string;
}

// A ClaimEvidencePair with the agent's judgement filled in.
export interface Verdict extends ClaimEvidencePair {
  verdict: VerdictKind;
  note: string;
}

// Outcome of folding the adjudicated verdicts back in. `ok` is false when any
// claim is refuted/unsupported, or still has a pair nobody judged
// (`unadjudicated`). `verdicts` carries the full list for `render`.
export interface VerifyResult {
  ok: boolean;
  pairs: number;
  adjudicated: number;
  supported: number;
  partial: number;
  refuted: number;
  unsupported: number;
  failures: { claimId: string; evidenceId: string; verdict: VerdictKind; note: string }[];
  unadjudicated: string[];
  verdicts?: Verdict[];
  // Pairs the answer holds beyond the ones judged here, because the worklist was
  // capped. They were judged by nobody.
  beyondCap?: number;
  // Set when there was no answer and evidence to compare the verdicts with.
  unbound?: boolean;
  // Fingerprint of the answer (cited claim text + citations) this ledger
  // adjudicated. `check --semantic` recomputes it from the current answer and
  // fails closed on a mismatch, so a stale VERIFY.json cannot validate an answer
  // whose claims changed since `verify --apply`.
  answerSig?: string;
  // The cited-claim ids the verify worklist covered. `check --semantic` fails
  // closed if any is missing an adjudicated verdict — so deleting a claim's
  // verdict rows (or an incomplete multi-agent fold) cannot slip the gate.
  claims?: string[];
}
