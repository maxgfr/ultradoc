import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cacheRoot, extdocsTtlMs } from "../config.js";
import { DOC_EXTRACTORS, PDF_EXTRACTORS } from "../engine.js";
import { shared } from "../util.js";
import { type ExtractResult, fetchAndExtract } from "./fetch.js";
import { EXTRACTOR_FIRECRAWL, EXTRACTOR_NATIVE, type FirecrawlOptions, firecrawlBase, probeFirecrawl } from "./firecrawl.js";

// One cache for every fetched page — the external docs URL and the web source's
// discovered pages alike. A page's text depends only on its URL and on WHICH
// extractor produced it, never on the question, so repeated questions about the
// same repo cost one fetch. That matters much more now: a Firecrawl scrape
// renders the page in a browser and is far more expensive than a raw GET.

// `v3` is the extraction-FORMAT generation (bumped when the shape of the stored
// text changes); the extractor id after it is the extractor IDENTITY. Both are
// in the filename on purpose: without the id, a week-old regex-stripped copy
// would shadow Firecrawl for the whole TTL after you start the stack, and the
// upgrade would look like it did nothing.
const CACHE_GEN = "v3";

// The on-disk name for (url, extractor). Exported so tests can assert the key.
// The readable half folds punctuation and is cut, so two long URLs can share it:
// the hash is what keeps one page's text from being cited as another's.
export function pageCacheFile(dir: string, url: string, extractor: string): string {
  const hash = createHash("sha256").update(url).digest("hex").slice(0, 12);
  return join(dir, `${url.replace(/[^a-z0-9]+/gi, "_").slice(0, 100)}-${hash}.${CACHE_GEN}-${extractor}.txt`);
}

// The shared-cache subdirectory holding URL-keyed pages. Exported because
// cache.ts must both skip it when listing repos AND clear it on `clean --all`;
// a second literal in that file is exactly how the two drift apart.
export const PAGES_DIR = "pages";

// What the fetch said about a text (a sign-in page answered, the text is cut) is
// kept beside it: served from the cache, the text is no more the page asked for
// than it was the first time.
const noteFile = (page: string): string => page.replace(/\.(v\d+-[^./]+\.txt)$/, ".note.$1");

function storedNote(page: string): string | undefined {
  try {
    return readFileSync(noteFile(page), "utf8").trim() || undefined;
  } catch {
    return undefined;
  }
}

// Web pages are not repo-specific, and `web --url` runs with no clone at all —
// so they cache under the shared cache root rather than beside a checkout.
export function webPageCacheDir(): string {
  return join(cacheRoot(), PAGES_DIR);
}

// This module keys its files on a plain extractor STRING, because the name goes
// into a path and a rung the engine does not know about would still have to be
// spellable. The engine's `ExtractResult` is narrower — a fixed union, with the
// built-in reader spelled as absence — so a value crossing back into one of its
// shapes is widened here rather than at four call sites.
const asExtractor = (id: string) => id as ExtractResult["extractor"];

// Which extractor THIS run will use, decided before the fetch so the cache can
// be looked up under the right key. The probe is memoised per process, so this
// costs one 2s probe per run at most.
export async function plannedExtractor(opts: FirecrawlOptions = {}): Promise<string> {
  const base = firecrawlBase(opts);
  if (!base) return EXTRACTOR_NATIVE;
  return (await probeFirecrawl(base)) ? EXTRACTOR_FIRECRAWL : EXTRACTOR_NATIVE;
}

// A PDF or an office file is read by a tool of its own, whichever extractor the
// run planned for pages. Its text is filed under that tool's name.
const DOCUMENT_READERS = [...new Set<string>([...PDF_EXTRACTORS, ...DOC_EXTRACTORS])].filter((id) => id !== EXTRACTOR_FIRECRAWL && id !== EXTRACTOR_NATIVE);

/** The latest copy of `url` this run can use, whatever its age. */
function storedPage(dir: string, url: string, planned: string): { file: string; extractor: string; at: number } | undefined {
  return [planned, ...DOCUMENT_READERS]
    .map((extractor) => {
      const file = pageCacheFile(dir, url, extractor);
      return { file, extractor, at: statSync(file, { throwIfNoEntry: false })?.mtimeMs ?? 0 };
    })
    .filter((copy) => copy.at)
    .sort((a, b) => b.at - a.at)[0];
}

// Fetch `url` through the cache in `dir`. A fresh entry for the extractor this
// run would use is served as-is; otherwise the page is refetched and stored
// under the extractor that ACTUALLY produced the text (a Firecrawl attempt that
// fell back writes the native entry, so the next run retries Firecrawl rather
// than inheriting a downgraded copy). If the refetch fails, the stale copy is
// served with a note rather than losing the page entirely.
export async function cachedPageText(dir: string, url: string, opts: FirecrawlOptions = {}): Promise<ExtractResult> {
  const planned = await plannedExtractor(opts);
  return shared(reading, pageCacheFile(dir, url, planned), () => readPage(dir, url, planned, opts));
}

// The sections of `doc` ask for the same page at the same time.
const reading = new Map<string, Promise<ExtractResult>>();

async function readPage(dir: string, url: string, planned: string, opts: FirecrawlOptions): Promise<ExtractResult> {
  let stored: ReturnType<typeof storedPage>;
  let cached: string | undefined;
  try {
    stored = storedPage(dir, url, planned);
    if (stored) cached = readFileSync(stored.file, "utf8");
  } catch {
    /* fall through to a live fetch */
  }
  const extractor = asExtractor(stored?.extractor ?? planned);
  const fresh = !!stored && Date.now() - stored.at < extdocsTtlMs();
  const about = stored && cached !== undefined ? storedNote(stored.file) : undefined;
  if (cached !== undefined && fresh) return { text: cached, extractor, finalUrl: url, status: 200, ...(about ? { note: about } : {}) };

  const res = await fetchAndExtract(url, opts);
  // What answers in place of the page is not a new version of it. Without an
  // earlier copy its text is kept, under the note that says what it is.
  const door = res.obstacle && res.obstacle.kind !== "paywall";
  const replaced = door && cached !== undefined && about !== res.note;
  if (res.text && !replaced) {
    // The engine reports the built-in reader as an ABSENT extractor rather than
    // the string "native", and this value is part of the cache FILENAME — so it
    // is normalised here, at the one place that turns it into a path.
    const out = pageCacheFile(dir, url, res.extractor ?? EXTRACTOR_NATIVE);
    try {
      mkdirSync(dir, { recursive: true });
      writeFileSync(out, res.text);
      if (res.note) writeFileSync(noteFile(out), res.note);
      else rmSync(noteFile(out), { force: true });
    } catch {
      /* caching is best-effort */
    }
    return res;
  }
  // Refetch failed — fall back to the stale copy rather than dropping the page.
  if (cached !== undefined) {
    const note = [`served a stale cached copy of ${url} (refetch failed)`, ...(replaced ? [res.note] : []), about].filter(Boolean).join(". ");
    return { text: cached, extractor, finalUrl: url, status: 200, note };
  }
  return res;
}
