import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join, dirname } from "node:path";
import type { RunContext, EvidenceItem } from "../../types.js";
import { embedOne } from "../../engine.js";
import { readText } from "../../walk.js";
import { httpGet, httpJson } from "../../sources/fetch.js";
import { clip, mapLimit, shared } from "../../util.js";
import { LIMITS } from "../../config.js";
import { fileUrl } from "../../source-url.js";

export interface SemanticResult {
  available: boolean;
  items: Omit<EvidenceItem, "id">[];
  notes: string[];
}

// All endpoints are local and keyless; everything heavy runs in Docker
// containers, so the published bundle stays dependency-free and only speaks HTTP
// to localhost.
const QDRANT = (process.env.ULTRADOC_QDRANT || "http://localhost:6333").replace(/\/$/, "");
const OLLAMA = (process.env.ULTRADOC_OLLAMA || "http://localhost:11434").replace(/\/$/, "");
const DEFAULT_EMBED_MODEL = "nomic-embed-text";
export const EMBED_MODEL = process.env.ULTRADOC_EMBED_MODEL || DEFAULT_EMBED_MODEL;
const MAX_CHUNKS = LIMITS.embedChunks;
const SNIPPET_CHARS = 1500;

interface Chunk {
  rel: string;
  start: number;
  end: number;
  text: string;
  isDoc: boolean;
}

// Split a file into overlapping line windows. Pure + exported for testing. Used
// for docs and for code files with no extracted symbols.
export function chunkText(rel: string, content: string, isDoc: boolean, opts: { windowLines?: number; overlap?: number; maxPerFile?: number } = {}): Chunk[] {
  const win = opts.windowLines ?? 60;
  const overlap = opts.overlap ?? 12;
  const maxPerFile = opts.maxPerFile ?? 40;
  const lines = content.split(/\r?\n/);
  const chunks: Chunk[] = [];
  const step = Math.max(1, win - overlap);
  for (let i = 0; i < lines.length && chunks.length < maxPerFile; i += step) {
    const slice = lines.slice(i, i + win);
    const text = slice.join("\n").trim();
    if (text.length < 16) continue;
    chunks.push({ rel, start: i + 1, end: Math.min(lines.length, i + win), text, isDoc });
  }
  return chunks;
}

// Chunk a code file at symbol boundaries so a function/class isn't split across
// the middle of its body: each symbol anchors a chunk spanning from its
// definition to the next symbol (capped at `win` lines). The region before the
// first symbol (imports/top-level) gets its own chunk. Docs, and files with no
// symbols, fall back to the fixed-window chunker. Pure + exported for testing.
export function chunkFile(
  rel: string,
  content: string,
  isDoc: boolean,
  symbolLines: number[],
  opts: { windowLines?: number; overlap?: number; maxPerFile?: number } = {},
): Chunk[] {
  const win = opts.windowLines ?? 60;
  const maxPerFile = opts.maxPerFile ?? 40;
  const MIN_LEADING = 5;
  const lines = content.split(/\r?\n/);
  const n = lines.length;
  const starts = [...new Set((symbolLines ?? []).filter((l) => l >= 1 && l <= n))].sort((a, b) => a - b);
  if (isDoc || starts.length === 0) return chunkText(rel, content, isDoc, opts);

  const chunks: Chunk[] = [];
  const add = (from: number, to: number): void => {
    if (chunks.length >= maxPerFile) return;
    const s = Math.max(1, from);
    const e = Math.min(n, to);
    if (e < s) return;
    const text = lines
      .slice(s - 1, e)
      .join("\n")
      .trim();
    if (text.length < 16) return;
    chunks.push({ rel, start: s, end: e, text, isDoc });
  };

  if (starts[0]! - 1 >= MIN_LEADING) add(1, starts[0]! - 1);
  for (let i = 0; i < starts.length && chunks.length < maxPerFile; i++) {
    const start = starts[i]!;
    const nextStart = i + 1 < starts.length ? starts[i + 1]! : n + 1;
    // Span the symbol body up to the next symbol, capped at `win` lines.
    add(start, Math.min(start + win - 1, nextStart - 1));
  }
  return chunks;
}

async function reachable(base: string, path = "/"): Promise<boolean> {
  const r = await httpGet(base + path, { timeoutMs: 2500 });
  return r.ok; // a healthy 2xx — a 5xx means up-but-broken, treat as unavailable
}

// Embedding is the engine's as of webindex v1.15.0. Two differences, and both
// are the engine's favour:
//
//   - it posts to /api/embed with `input`, not the legacy /api/embeddings with
//     `prompt`. Same model, current endpoint.
//   - it batches, and PRESERVES INPUT ORDER. A vector carries no identity, so a
//     race-ordered result attaches every one to the wrong chunk — silently,
//     which is the failure mode a per-chunk call cannot have but also cannot
//     amortise.
//
// Kept singular here under a name the engine does not own, because every call
// site below wants one vector for one string and `null` for "no vector".
async function embedOneChunk(text: string): Promise<number[] | null> {
  const v = await embedOne(text, { base: OLLAMA, model: EMBED_MODEL });
  return v && v.length ? v : null;
}

// One collection per working tree, not per slug: two branches of a repository
// share a slug, and so do names that are the same once folded or cut.
function collectionName(slug: string, repoDir: string): string {
  return `ultradoc_${slug.replace(/[^a-z0-9_]/gi, "_").slice(0, 60)}_${createHash("sha256").update(repoDir).digest("hex").slice(0, 12)}`;
}

function markerPath(repoDir: string): string {
  return join(repoDir, ".ultradoc", "semantic.json");
}

async function collectionExists(name: string): Promise<boolean> {
  const r = await httpJson("GET", `${QDRANT}/collections/${name}`);
  return r.ok && r.data?.result?.status !== undefined;
}

// Build the per-repo vector collection if it isn't already present for this
// commit: chunk code (at symbol boundaries) + docs, embed the chunks in
// parallel, upsert into Qdrant. Returns notes when the index is partial.
type Built = { name: string; notes: string[] } | { error: string };
// The sections of `doc` ask at the same time, and a build starts by deleting.
const building = new Map<string, Promise<Built>>();

async function buildIfNeeded(ctx: RunContext): Promise<Built> {
  const name = collectionName(ctx.repoRef.slug, ctx.repoDir);
  const marker = markerPath(ctx.repoDir);
  const commit = ctx.index.commit ?? "HEAD";

  let earlier: string | undefined;
  if (existsSync(marker)) {
    try {
      const m = JSON.parse(readFileSync(marker, "utf8"));
      if (typeof m.collection === "string" && m.collection.startsWith("ultradoc_") && m.collection !== name) earlier = m.collection;
      if (m.collection === name && m.commit === commit && (m.model ?? DEFAULT_EMBED_MODEL) === EMBED_MODEL && (await collectionExists(name))) {
        return { name, notes: [] };
      }
    } catch {
      /* rebuild */
    }
  }

  // Symbol start-lines per file so code chunks respect definition boundaries.
  const symbolLines = new Map<string, number[]>();
  for (const s of ctx.index.symbols) {
    const arr = symbolLines.get(s.file) ?? [];
    arr.push(s.line);
    symbolLines.set(s.file, arr);
  }
  const codeFiles = symbolLines.size ? [...symbolLines.keys()] : [];
  const files = [...new Set([...codeFiles, ...ctx.index.docFiles])];
  const chunks: Chunk[] = [];
  let capped = false;
  for (const rel of files) {
    if (chunks.length >= MAX_CHUNKS) {
      capped = true;
      break;
    }
    const content = readText(join(ctx.repoDir, rel));
    if (!content) continue;
    const isDoc = ctx.index.docFiles.includes(rel);
    for (const c of chunkFile(rel, content, isDoc, symbolLines.get(rel) ?? [])) {
      chunks.push(c);
      if (chunks.length >= MAX_CHUNKS) {
        capped = true;
        break;
      }
    }
  }
  if (chunks.length === 0) return { error: "no chunkable content to embed" };

  // Embed all chunks in parallel (bounded concurrency), preserving order so
  // point ids are stable. A failed embed yields null and is counted.
  const vectors = await mapLimit(chunks, LIMITS.embedConcurrency, (c) => embedOneChunk(c.text));
  const dim = vectors.find((v): v is number[] => Array.isArray(v) && v.length > 0)?.length;
  if (!dim) return { error: `embedding failed (is the '${EMBED_MODEL}' model pulled in Ollama?)` };
  const failed = vectors.filter((v) => !v).length;

  // We only reach here when (re)building — marker missing, commit changed, or
  // the collection is gone. Delete any existing collection first so a rebuild
  // with fewer chunks can't leave stale points behind or mix commits.
  await httpJson("DELETE", `${QDRANT}/collections/${name}`);
  if (earlier) await httpJson("DELETE", `${QDRANT}/collections/${encodeURIComponent(earlier)}`);
  const create = await httpJson("PUT", `${QDRANT}/collections/${name}`, {
    vectors: { size: dim, distance: "Cosine" },
  });
  if (!create.ok) return { error: `could not create Qdrant collection (${create.status})` };

  let points: any[] = [];
  const flush = async (): Promise<boolean> => {
    if (!points.length) return true;
    const up = await httpJson("PUT", `${QDRANT}/collections/${name}/points?wait=true`, { points });
    points = [];
    return up.ok;
  };
  for (let i = 0; i < chunks.length; i++) {
    const vector = vectors[i];
    if (!vector) continue;
    const c = chunks[i]!;
    points.push({ id: i + 1, vector, payload: { rel: c.rel, start: c.start, end: c.end, isDoc: c.isDoc, snippet: c.text.slice(0, SNIPPET_CHARS) } });
    if (points.length >= 64 && !(await flush())) return { error: "failed to upsert vectors to Qdrant" };
  }
  if (!(await flush())) return { error: "failed to upsert vectors to Qdrant" };

  const notes: string[] = [];
  if (capped) notes.push(`Embedded ${chunks.length} chunks (repo has more) — raise ULTRADOC_MAX_CHUNKS for fuller semantic coverage.`);
  if (failed) notes.push(`${failed} chunk(s) failed to embed — the semantic index is partial.`);

  // If more than 20% of chunks failed the index is too hollow to trust; skip the
  // marker so the next run retries instead of reusing a partial collection.
  const tooHollow = failed / chunks.length > 0.2;
  if (!tooHollow) {
    try {
      mkdirSync(dirname(marker), { recursive: true });
      writeFileSync(marker, JSON.stringify({ collection: name, commit, model: EMBED_MODEL, chunks: chunks.length, dim }));
    } catch {
      /* persistence is best-effort */
    }
  }
  return { name, notes };
}

// Tier-2 semantic retrieval. Returns available:false (so the code source falls
// back to lexical) whenever the local stack is unreachable, the model isn't
// pulled, or indexing fails — never throws, never blocks the answer.
export async function qdrantSearch(ctx: RunContext): Promise<SemanticResult> {
  const fallbackNote = (why: string): SemanticResult => ({
    available: false,
    items: [],
    notes: [`Semantic mode unavailable (${why}); used Tier-1 lexical + structural search.`],
  });

  if (!(await reachable(QDRANT))) return fallbackNote(`Qdrant not reachable at ${QDRANT} — run \`ultradoc semantic up\``);
  if (!(await reachable(OLLAMA, "/api/tags"))) return fallbackNote(`Ollama not reachable at ${OLLAMA}`);

  const built = await shared(building, ctx.repoDir, () => buildIfNeeded(ctx));
  if ("error" in built) return fallbackNote(built.error);
  const buildNotes = built.notes;

  const qv = await embedOneChunk(ctx.options.question);
  if (!qv) return fallbackNote("could not embed the question");

  const res = await httpJson("POST", `${QDRANT}/collections/${built.name}/points/search`, {
    vector: qv,
    limit: ctx.options.perSource,
    with_payload: true,
  });
  if (!res.ok) return fallbackNote(`Qdrant search failed (${res.status})`);

  const items = (res.data?.result ?? []).map((hit: any) => {
    const p = hit.payload ?? {};
    // Read from the lines the location names, and marked when cut: that is what
    // `check` compares. The payload holds a start of the chunk without a mark.
    const lines = readText(join(ctx.repoDir, String(p.rel)))?.split(/\r?\n/);
    const loc = `${p.rel}:${p.start}-${p.end}`;
    return {
      source: "code" as const,
      title: `${p.rel} — semantic match`,
      ref: p.rel,
      location: loc,
      score: Number((hit.score ?? 0).toFixed(4)),
      snippet: lines ? clip(lines.slice(p.start - 1, p.end).join("\n"), SNIPPET_CHARS) : (p.snippet ?? ""),
      url: fileUrl(ctx.repoRef, ctx.index.commit, String(p.rel), { start: p.start, end: p.end }),
      meta: { semantic: true },
    };
  });

  return { available: true, items, notes: [`Semantic search via Qdrant + ${EMBED_MODEL} (local).`, ...buildNotes] };
}
