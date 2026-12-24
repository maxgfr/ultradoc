import { ensureRepoClone, targetRepo } from "./clone.js";
import { ensureIndex } from "./index/structural.js";
import { resolveWorkspacePackage } from "./index/workspaces.js";
import { runSources } from "./sources/registry.js";
import { assertDossierDir, assignIds, runsDir, writeDossier } from "./dossier.js";
import { claimRunDir } from "./engine.js";
import { buildDrillPlan, writeDrillPlan } from "./drill-plan.js";
import type { AskOptions, RunContext, DossierMeta, EvidenceItem, SourceKind } from "./types.js";
import type { DossierPaths } from "./dossier.js";

// Resolve a repo, ensure a working tree exists (clone or local), and build/load
// the structural index. The shared setup behind every retrieval command.
export async function buildContext(options: AskOptions): Promise<RunContext> {
  const t0 = Date.now();
  const repoRef = targetRepo(options.repo);
  const repoDir = await ensureRepoClone(repoRef, { refresh: options.refresh, branch: options.ref });
  const cloneMs = Date.now() - t0;
  // Pass the repo/owner name so docs-URL discovery can prefer the project's own
  // documentation over links to dependencies.
  const project = [repoRef.repo, repoRef.owner].filter((x): x is string => !!x);
  const index = ensureIndex(repoDir, repoRef.slug, { refresh: options.refresh, project });
  const indexMs = Date.now() - t0 - cloneMs;

  // --package: resolve to one workspace package and scope retrieval to its
  // subtree. An unknown name fails loudly with what actually exists.
  let scopePkg: ReturnType<typeof resolveWorkspacePackage>;
  if (options.pkg) {
    scopePkg = resolveWorkspacePackage(index.packages, options.pkg);
    if (!scopePkg) {
      const known = index.packages.length
        ? `known packages: ${index.packages.map((p) => `${p.name} (${p.dir})`).join(", ")}`
        : "this repo declares no workspace packages";
      throw new Error(`--package "${options.pkg}" does not match one package — ${known}`);
    }
  }
  return { repoRef, repoDir, index, options: { ...options, repo: repoRef.raw }, scopePkg, scopeDir: scopePkg?.dir, setupTimings: { cloneMs, indexMs } };
}

export interface AskResult {
  dir: string;
  evidence: EvidenceItem[];
  meta: DossierMeta;
  paths: DossierPaths;
}

// Full `ask`: retrieve from every selected source, assemble a dossier, write it
// to disk. The model then reads EVIDENCE.md, writes ANSWER.md beside it, and
// runs `ultradoc check`.
export async function runAsk(options: AskOptions): Promise<AskResult> {
  const t0 = Date.now();
  if (options.out) assertDossierDir(options.out, "ask");
  const ctx = await buildContext(options);
  const results = await runSources(ctx);
  const evidence = assignIds(results);
  // Per-source timings (sources run concurrently, so they don't sum to total).
  const sourceMs: Partial<Record<SourceKind, number>> = {};
  for (const r of results) if (r.ms !== undefined) sourceMs[r.source] = r.ms;
  const meta: DossierMeta = {
    question: options.question,
    repo: ctx.repoRef.raw,
    host: ctx.repoRef.host,
    ref: options.ref,
    commit: ctx.index.commit,
    repoDir: ctx.repoDir,
    pkg: ctx.scopePkg?.name,
    sources: options.sources,
    semantic: options.semantic,
    evidenceCount: evidence.length,
    builtAt: new Date().toISOString(),
    notes: results.flatMap((r) => r.notes),
    timings: {
      cloneMs: ctx.setupTimings?.cloneMs ?? 0,
      indexMs: ctx.setupTimings?.indexMs ?? 0,
      totalMs: Date.now() - t0,
      sources: sourceMs,
    },
    fallbacks: results.flatMap((r) => r.fallbacks ?? []),
  };
  const dir = options.out ?? claimRunDir(runsDir(ctx.repoDir));
  const paths = writeDossier(dir, evidence, meta);
  // Persist the deterministic retrieval fan-out ({query-variant × drill-source}
  // cells) beside the dossier — the worklist `orchestrate` fans out to explorer
  // subagents, and the drill checklist a sequential agent walks by hand.
  writeDrillPlan(
    dir,
    buildDrillPlan({
      question: options.question,
      repo: ctx.repoRef.raw,
      ref: options.ref,
      pkg: ctx.scopePkg?.name,
      askedSources: options.sources,
    }),
  );
  return { dir, evidence, meta, paths };
}

// Single-source drill-down used by `ultradoc code|issues|prs|docs|so`. Returns
// ranked evidence without writing a dossier — the model reads it from stdout.
export async function runSingleSource(options: AskOptions, kind: SourceKind): Promise<{ ctx: RunContext; evidence: EvidenceItem[]; notes: string[] }> {
  const ctx = await buildContext({ ...options, sources: [kind] });
  const results = await runSources(ctx);
  return { ctx, evidence: assignIds(results), notes: results.flatMap((r) => r.notes) };
}
