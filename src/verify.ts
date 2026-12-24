import { fenceFor, readEvidence } from "./dossier.js";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { ClaimEvidencePair, EvidenceItem, Verdict, VerdictKind, VerifyResult } from "./types.js";
import { answerClaimSignature, claimUnitsOf, citedEvidenceIds, resolveAnswerPath } from "./check.js";
import { claimWords, isClaim, isDeclaredUnknown } from "./citations.js";
import { LIMITS } from "./config.js";
import { writeFileAtomic } from "./util.js";

// Bounds the verification loop (claim↔evidence pairs adjudicated per run).
export const VERIFY_MAX = LIMITS.verifyPairs;
const VALID_VERDICTS: VerdictKind[] = ["supported", "partial", "refuted", "unsupported"];

export interface VerifyWorklist {
  run: string;
  pairs: ClaimEvidencePair[];
  uncitedClaims: { claimId: string; claim: string }[]; // claims with no citation — cite or delete
  total: number; // pairs the answer holds; more than `pairs` when the cap cut some
}

export interface BuiltWorklist {
  worklist: VerifyWorklist;
  total: number; // claim↔evidence pairs derivable from the answer before the cap
  kept: number; // pairs in this (possibly capped) worklist
}

/** What a verdict on this pair is about: the claim's words, and the evidence as the judge saw it. */
export function pairSig(p: Pick<ClaimEvidencePair, "claim" | "evidenceId" | "ref" | "digest">): string {
  const about = [claimWords(p.claim), p.evidenceId, p.ref, p.digest];
  return createHash("sha256").update(JSON.stringify(about)).digest("hex").slice(0, 16);
}

/** The id of a pair within one answer. */
export const pairKey = (p: { claimId: string; evidenceId: string }): string => `${p.claimId}/${p.evidenceId}`;

// Flatten ANSWER.md's claim units into individual claim strings: a text unit is
// one claim; each list item is its own claim.
function claimStrings(text: string): string[] {
  const out: string[] = [];
  for (const u of claimUnitsOf(text)) {
    // Declared unknowns cite nothing by construction — listing them as
    // "uncited claims to cite or delete" would tell the agent to delete exactly
    // the honesty the skill demands.
    if (isDeclaredUnknown(u)) continue;
    if (u.kind === "text") out.push(u.text);
    else for (const it of u.items) out.push(it);
  }
  return out;
}

// Derive the claim↔evidence verification worklist from the dossier — PURE, no
// file writes. For every claim in the answer that cites a real evidence item,
// emit one pair per cited item with the item's snippet as the digest, so a
// skeptic agent judges whether the source actually SUPPORTS the claim.
// Deterministic; the JUDGEMENT is the agent's. Capped at maxVerify (highest-score
// evidence first, stable by claim/id).
//
// `runVerify` persists the result; `check --semantic`'s coverage gate re-derives
// it to detect a claim whose verdict rows were dropped (trustless coverage — it
// must NOT trust the persisted claims[]). Same claim granularity, claimId
// numbering, and cap as before, so the re-derived pairs line up with what
// `verify` emitted for the same answer + evidence.
export function buildWorklist(dir: string, opts: { maxVerify?: number; answerFile?: string; answerText?: string } = {}): BuiltWorklist {
  const evidencePath = join(dir, "evidence.json");
  if (!existsSync(evidencePath)) throw new Error(`No evidence.json in ${dir} — run \`ultradoc ask\` first.`);
  const evidence = readEvidence(evidencePath);
  const byId = new Map(evidence.map((e) => [e.id, e] as const));
  let answer = opts.answerText;
  if (answer === undefined) {
    const answerPath = resolveAnswerPath(dir, opts.answerFile);
    if (!answerPath) throw new Error(`No ${opts.answerFile ?? "ANSWER.md or DOC.md"} in ${dir} — write the answer first.`);
    answer = readFileSync(answerPath, "utf8");
  }

  const pairs: (ClaimEvidencePair & { score: number })[] = [];
  const uncitedClaims: { claimId: string; claim: string }[] = [];
  let claimNo = 0;
  for (const claim of claimStrings(answer)) {
    const ids = citedEvidenceIds(claim, evidence);
    claimNo++;
    const claimId = `C${claimNo}`;
    if (!ids.length) {
      // An uncited claim can never be adjudicated (no evidence to weigh), so it
      // is not a verify pair — but surface it so it isn't silently accepted.
      if (isClaim(claim)) uncitedClaims.push({ claimId, claim: claim.trim().slice(0, 400) });
      continue;
    }
    for (const id of ids) {
      const e = byId.get(id);
      if (!e) continue;
      const pair = {
        claimId,
        claim: claim.trim(),
        evidenceId: id,
        ref: e.ref,
        source: e.source,
        // Whole, like the claim: both used to be cut without a word, and a judge
        // told to refuse what the text does not say then refused a claim whose
        // line was past the cut. Every source bounds its own excerpts.
        digest: e.snippet || e.title || e.ref,
        ...(e.source === "issue" || e.source === "pr" ? { crossCheck: true } : {}),
        score: e.score,
      };
      pairs.push({ ...pair, sig: pairSig(pair) });
    }
  }

  // Cap deterministically: highest-score evidence first, stable by claim/id.
  const max = Math.max(1, Math.floor(opts.maxVerify ?? VERIFY_MAX));
  const kept =
    pairs.length > max
      ? pairs
          .slice()
          .sort((a, b) => b.score - a.score || a.claimId.localeCompare(b.claimId) || a.evidenceId.localeCompare(b.evidenceId))
          .slice(0, max)
      : pairs;
  const worklist: VerifyWorklist = { run: dir, pairs: kept.map(({ score, ...rest }) => rest), uncitedClaims, total: pairs.length };
  return { worklist, total: pairs.length, kept: kept.length };
}

// Phase A — build the claim↔evidence verification worklist AND persist it
// (VERIFY.todo.json machine worklist + VERIFY.md human checklist). Thin wrapper
// over `buildWorklist`; see its comment for the derivation + cap contract.
export function runVerify(dir: string, opts: { maxVerify?: number; answerFile?: string } = {}): VerifyWorklist {
  const { worklist, total, kept } = buildWorklist(dir, opts);
  const todo = {
    run: dir,
    // The fold must compare the verdicts with the answer they were given for.
    ...(opts.answerFile ? { answerFile: opts.answerFile } : {}),
    pairs: worklist.pairs.map((p) => ({ ...p, verdict: null as VerdictKind | null, note: "" })),
    uncitedClaims: worklist.uncitedClaims,
  };
  writeFileAtomic(join(dir, "VERIFY.todo.json"), JSON.stringify(todo, null, 2));
  writeFileAtomic(join(dir, "VERIFY.md"), renderWorklistMd(worklist, total, kept));
  return worklist;
}

function renderWorklistMd(wl: VerifyWorklist, total: number, kept: number): string {
  const out: string[] = [];
  out.push(`# Verification worklist`);
  out.push("");
  out.push(
    `For each pair, open the cited evidence and judge whether it **supports** the claim. ` +
      `In \`VERIFY.todo.json\`, set each \`verdict\` to one of supported · partial · refuted · unsupported, ` +
      `add a short \`note\`, save it (e.g. as \`verdicts.json\`), then run ` +
      `\`ultradoc verify --apply verdicts.json --run <dir>\`. Keep each row's \`sig\`: it says which claim and evidence the verdict is about.`,
  );
  if (wl.pairs.some((p) => p.crossCheck)) {
    out.push("");
    out.push(
      `Pairs flagged **⚠ cross-check** are grounded in an issue/PR — a tracker thread describes ` +
        `behavior at a point in time. Judge them by cross-check against CURRENT code: if the current ` +
        `source contradicts the claim, mark it refuted (or partial with a temporal qualifier citing the fixing release).`,
    );
  }
  if (kept < total) out.push(`\n_Showing ${kept} of ${total} pair(s) — capped at the highest-score evidence._`);
  out.push("");
  for (const p of wl.pairs) {
    out.push(`## ${p.claimId} · ${p.evidenceId} (${p.source} · ${p.ref})${p.crossCheck ? " · ⚠ cross-check" : ""} · sig ${p.sig}`);
    out.push(`**Claim:** ${p.claim}`);
    // Fenced as in EVIDENCE.md: this is outsider text, and a line of it could
    // otherwise pass for a line of the worklist.
    const fence = fenceFor(p.digest);
    out.push(`**Cited evidence:**`, "", fence, p.digest, fence, "");
    out.push(`**Verdict:** _____ · **Note:** _____`);
    out.push("");
  }
  if (wl.uncitedClaims.length) {
    out.push(`## Uncited claims — cite or delete`);
    out.push("");
    out.push(`These claim(s) cite no evidence, so verify cannot adjudicate them. Cite an evidence id or remove the claim (\`check\` fails on low coverage):`);
    out.push("");
    for (const u of wl.uncitedClaims) out.push(`- **${u.claimId}:** ${u.claim}`);
    out.push("");
  }
  return out.join("\n");
}

// Phase B — read an agent-filled verdicts file (a `{ pairs: Verdict[] }` object,
// a `{ verdicts: Verdict[] }` object — the shape the orchestrate-emitted skeptic
// fragments return — or a bare `Verdict[]` array), validate it FAIL-CLOSED,
// reduce it to a VerifyResult, and persist VERIFY.json (the gate result + the
// full list, which `check --semantic` and `render` read).
//
// Every row must be about a pair of the answer as it stands: a verdict given for
// other words or other evidence is refused, whatever ids it carries.
export function applyVerdicts(dir: string, verdictsPath: string, opts: { answerFile?: string } = {}): VerifyResult {
  if (!existsSync(verdictsPath)) {
    throw new Error(`No verdicts file at ${verdictsPath} — adjudicate VERIFY.todo.json and save it as verdicts.json first.`);
  }
  const raw = JSON.parse(readFileSync(verdictsPath, "utf8"));
  const list: any[] = Array.isArray(raw) ? raw : Array.isArray(raw?.pairs) ? raw.pairs : Array.isArray(raw?.verdicts) ? raw.verdicts : [];
  // Fail closed: a file that yields no rows means the fold never engaged —
  // exiting green here would silently discard the whole adjudication.
  if (list.length === 0) {
    throw new Error(`${verdictsPath}: no verdict rows found — expected a bare array, { pairs: [...] } or { verdicts: [...] } with at least one row.`);
  }
  const problems: string[] = [];
  const verdicts: Verdict[] = [];
  for (const [i, v] of (list as any[]).entries()) {
    if (!v || typeof v.claimId !== "string" || typeof v.evidenceId !== "string") {
      problems.push(`row ${i + 1}: missing claimId/evidenceId`);
      continue;
    }
    // An explicit-but-unknown token is a typo, not an un-adjudication: hard-error
    // beats silently downgrading a "REFUTED!!" to a warning-level unadjudicated.
    if (v.verdict != null && !VALID_VERDICTS.includes(v.verdict)) {
      problems.push(`row ${i + 1} (${v.claimId}:${v.evidenceId}): invalid verdict "${String(v.verdict)}" — expected ${VALID_VERDICTS.join("|")} or null`);
      continue;
    }
    const verdict = VALID_VERDICTS.includes(v.verdict) ? (v.verdict as VerdictKind) : (undefined as unknown as VerdictKind);
    verdicts.push({
      claimId: v.claimId,
      claim: typeof v.claim === "string" ? v.claim : "",
      evidenceId: v.evidenceId,
      ref: typeof v.ref === "string" ? v.ref : "",
      source: v.source,
      digest: typeof v.digest === "string" ? v.digest : "",
      ...(typeof v.sig === "string" ? { sig: v.sig } : {}),
      verdict,
      note: typeof v.note === "string" ? v.note : "",
    });
  }
  const given = new Map<string, VerdictKind>();
  for (const v of verdicts) {
    const earlier = given.get(pairKey(v));
    if (v.verdict && earlier && earlier !== v.verdict) problems.push(`${pairKey(v)}: judged both ${earlier} and ${v.verdict} — keep one row`);
    if (v.verdict) given.set(pairKey(v), v.verdict);
  }
  if (problems.length) {
    throw new Error(`${verdictsPath}: ${problems.length} malformed row(s) — fix them and re-apply (fail-closed):\n  - ${problems.join("\n  - ")}`);
  }
  const answerFile = opts.answerFile ?? worklistAnswer(dir);
  const bound = bindVerdicts(dir, verdicts, answerFile);
  const result = reduceVerdicts(bound?.verdicts ?? verdicts);
  if (!bound) {
    result.ok = false;
    result.unbound = true;
  } else if (bound.beyondCap) result.beyondCap = bound.beyondCap;
  // Bind the ledger to the answer it adjudicated so `check --semantic` can fail
  // closed if the answer changes afterwards. Best-effort: if the answer or
  // evidence isn't present (e.g. an isolated apply), omit the signature.
  const answerSig = answerSignatureFor(dir, answerFile);
  // The cited claims this ledger speaks for: a diagnostic, `check --semantic`
  // derives its own list.
  const claims = [...new Set((bound?.verdicts ?? verdicts).map((v) => v.claimId))];
  writeFileAtomic(
    join(dir, "VERIFY.json"),
    JSON.stringify({ ...result, verdicts: bound?.verdicts ?? verdicts, ...(answerSig ? { answerSig } : {}), claims }, null, 2),
  );
  return result;
}

/** The answer file the worklist was built from, when it was not the default one. */
function worklistAnswer(dir: string): string | undefined {
  try {
    const name = JSON.parse(readFileSync(join(dir, "VERIFY.todo.json"), "utf8"))?.answerFile;
    return typeof name === "string" ? name : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The rows, matched with the pairs of the current answer, plus one unjudged row
 * for every pair of the worklist they leave out. Undefined when there is no
 * answer to match them with; throws when a row is about something else.
 */
function bindVerdicts(dir: string, rows: Verdict[], answerFile?: string): { verdicts: Verdict[]; beyondCap: number } | undefined {
  let current: ClaimEvidencePair[];
  try {
    current = buildWorklist(dir, { answerFile, maxVerify: Number.MAX_SAFE_INTEGER }).worklist.pairs;
  } catch {
    return undefined;
  }
  const byKey = new Map(current.map((p) => [pairKey(p), p] as const));
  const stale: string[] = [];
  const unsigned: string[] = [];
  const verdicts: Verdict[] = [];
  for (const row of rows) {
    const pair = byKey.get(pairKey(row));
    // A row edited in the worklist carries the text it was judged on, and a
    // subagent's fragment the signature alone. Everything it does carry counts.
    const seen = [row.sig, row.claim && row.digest ? pairSig(row) : undefined].filter((s) => s !== undefined);
    const other = pair && ((row.claim && claimWords(row.claim) !== claimWords(pair.claim)) || (row.digest && row.digest !== pair.digest));
    if (!seen.length) unsigned.push(pairKey(row));
    else if (!pair || other || seen.some((s) => s !== pair.sig)) stale.push(pairKey(row));
    else verdicts.push({ ...pair, verdict: row.verdict, note: row.note });
  }
  const again = "re-run `verify`, judge the new worklist and apply that";
  if (stale.length) {
    throw new Error(
      `${stale.length} verdict(s) were given for another claim text or other evidence (${stale.join(", ")}): the answer or the dossier changed since — ${again}.`,
    );
  }
  if (unsigned.length) {
    throw new Error(
      `${unsigned.length} verdict(s) do not say what they were given for (${unsigned.join(", ")}): copy each pair's \`sig\` from VERIFY.todo.json into its row.`,
    );
  }
  const judged = new Set(verdicts.map(pairKey));
  const asked = new Set([...buildWorklist(dir, { answerFile }).worklist.pairs.map(pairKey), ...worklistPairs(dir)]);
  for (const pair of current) {
    if (asked.has(pairKey(pair)) && !judged.has(pairKey(pair))) verdicts.push({ ...pair, verdict: undefined as unknown as VerdictKind, note: "" });
  }
  return { verdicts, beyondCap: current.length - new Set(verdicts.map(pairKey)).size };
}

// The pairs the run's worklist (VERIFY.todo.json) asked about: more than the
// default ones when it was built with a higher cap.
function worklistPairs(dir: string): string[] {
  try {
    const todo = JSON.parse(readFileSync(join(dir, "VERIFY.todo.json"), "utf8"));
    return Array.isArray(todo?.pairs) ? todo.pairs.map(pairKey) : [];
  } catch {
    return [];
  }
}

// Compute the current answer's cited-claim fingerprint for the run dir, or null
// when the answer/evidence can't be read.
function answerSignatureFor(dir: string, answerFile?: string): string | null {
  try {
    const answerPath = resolveAnswerPath(dir, answerFile);
    const evidencePath = join(dir, "evidence.json");
    if (!answerPath || !existsSync(evidencePath)) return null;
    const evidence = readEvidence(evidencePath);
    return answerClaimSignature(readFileSync(answerPath, "utf8"), evidence);
  } catch {
    return null;
  }
}

// A ledger is a file anyone can edit: a word that is no verdict judges nothing.
export const isJudged = (v: Pick<Verdict, "verdict">): boolean => VALID_VERDICTS.includes(v.verdict);

// Fold per-pair verdicts into a pass/fail. A claim FAILS if a cited evidence
// item REFUTES it, or if every one of its fully-adjudicated cited items is
// `unsupported` (nothing actually backs the claim). A pair still missing a
// verdict is reported as unadjudicated, and keeps the result from passing.
export function reduceVerdicts(verdicts: Verdict[]): VerifyResult {
  const counts: Record<VerdictKind, number> = { supported: 0, partial: 0, refuted: 0, unsupported: 0 };
  for (const v of verdicts) if (v.verdict && counts[v.verdict] !== undefined) counts[v.verdict]++;

  const byClaim = new Map<string, Verdict[]>();
  for (const v of verdicts) {
    const group = byClaim.get(v.claimId) ?? [];
    group.push(v);
    byClaim.set(v.claimId, group);
  }

  const failures: VerifyResult["failures"] = [];
  const unadjudicated: string[] = [];
  for (const [claimId, group] of byClaim) {
    const adjudicated = group.filter(isJudged);
    if (adjudicated.length < group.length) unadjudicated.push(claimId);
    const refuted = adjudicated.find((g) => g.verdict === "refuted");
    const hasSupport = adjudicated.some((g) => g.verdict === "supported" || g.verdict === "partial");
    if (refuted) {
      failures.push({ claimId, evidenceId: refuted.evidenceId, verdict: "refuted", note: refuted.note });
    } else if (adjudicated.length === group.length && adjudicated.length > 0 && !hasSupport) {
      const u = adjudicated.find((g) => g.verdict === "unsupported") ?? adjudicated[0]!;
      failures.push({ claimId, evidenceId: u.evidenceId, verdict: u.verdict, note: u.note });
    }
  }

  return {
    ok: failures.length === 0 && unadjudicated.length === 0,
    pairs: verdicts.length,
    adjudicated: verdicts.filter(isJudged).length,
    supported: counts.supported,
    partial: counts.partial,
    refuted: counts.refuted,
    unsupported: counts.unsupported,
    failures,
    unadjudicated,
  };
}

export function formatVerifyReport(r: VerifyResult): string {
  const lines: string[] = [];
  lines.push(`ultradoc verify: ${r.adjudicated}/${r.pairs} pair(s) adjudicated`);
  lines.push(`  supported: ${r.supported} · partial: ${r.partial} · refuted: ${r.refuted} · unsupported: ${r.unsupported}`);
  for (const f of r.failures.slice(0, 12)) {
    lines.push(`  ✗ ${f.claimId} (${f.evidenceId}): ${f.verdict}${f.note ? " — " + f.note : ""}`);
  }
  if (r.unadjudicated.length) {
    lines.push(`  ⚠ ${r.unadjudicated.length} claim(s) not fully adjudicated: ${r.unadjudicated.join(", ")}`);
  }
  if (r.beyondCap)
    lines.push(`  ⚠ ${r.beyondCap} pair(s) past the worklist's cap were judged by nobody: re-run \`verify --max-verify ${r.pairs + r.beyondCap}\``);
  if (r.unbound) lines.push(`  ✗ no answer and evidence in this run to compare the verdicts with`);
  else if (r.failures.length) lines.push(`  ✗ some claims are refuted or unsupported`);
  else if (!r.ok) lines.push(`  ✗ not verified: some claims have not been judged`);
  else lines.push(r.beyondCap ? `  ✓ every claim judged is backed by a cited evidence item` : `  ✓ every claim is backed by a cited evidence item`);
  return lines.join("\n");
}
