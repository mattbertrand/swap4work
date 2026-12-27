// Persistent staging for the daily digest listing scan.
//
// The scan walks the eligible listing set with cursor pagination. Every page is
// written to DigestCandidate BEFORE the DigestRun checkpoint advances, so an
// invocation that runs out of budget (or stops) leaves behind everything it had
// already collected. The next invocation resumes from the saved cursor and the
// staged rows instead of re-reading the dataset from the beginning and throwing
// away the candidates it held only in memory.
//
// Identity: each candidate is keyed `<run_day>:<item_id>`, so re-staging a page
// after an interruption matches the existing row and creates no duplicate.
// Base44 has no unique constraint, so two writers racing on the same page could
// still create the same key twice; collapseDuplicates() keeps the earliest row
// and deletes the extras after every write, reading EVERY matching row (with
// cursor pagination) rather than only the first page of them.
//
// Rows also carry the run id that staged them, so cleanup can be scoped to the
// exact completed run instead of a whole calendar day. Reads stay scoped to the
// day, so a run that takes over an interrupted scan still sees everything that
// was staged for it.

const KEY_CHUNK = 40;
const READ_PAGE = 200;

export function candidateKey(day: string, itemId: string) {
  return `${day}:${itemId}`;
}

function pageRows(page: any) {
  return Array.isArray(page) ? page : (page?.items || []);
}

function num(value: any) {
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function byCreated(a: any, b: any) {
  const x = String(a?.created_date || '');
  const y = String(b?.created_date || '');
  if (x !== y) return x < y ? -1 : 1;
  return String(a?.id || '') < String(b?.id || '') ? -1 : 1;
}

// The stored snapshot: everything matching needs, plus the card fields so the
// staged set is self-describing. Nothing here is trusted for the email itself —
// the listing is re-read from item_id immediately before it is included.
export function candidateRow(runId: string, day: string, listing: any) {
  return {
    run_id: runId,
    run_day: day,
    candidate_key: candidateKey(day, listing.id),
    item_id: listing.id,
    offerer_id: listing.offerer_id || null,
    listing_created_at: listing.created_date || null,
    listing_type: listing.listing_type || null,
    title: String(listing.title || '').slice(0, 200),
    description: String(listing.description || '').slice(0, 600),
    category: listing.category || null,
    location: listing.location || null,
    latitude: num(listing.latitude),
    longitude: num(listing.longitude),
    photos: Array.isArray(listing.photos) ? listing.photos.filter(Boolean).slice(0, 3) : [],
    cover_image: listing.cover_image || null,
  };
}

// Rebuilds the listing shape the digest logic expects, from a staged row.
export function listingFromCandidate(row: any) {
  return {
    id: row.item_id,
    offerer_id: row.offerer_id,
    created_date: row.listing_created_at,
    listing_type: row.listing_type,
    title: row.title,
    description: row.description,
    category: row.category,
    location: row.location,
    latitude: row.latitude,
    longitude: row.longitude,
    photos: Array.isArray(row.photos) ? row.photos : [],
    cover_image: row.cover_image,
  };
}

// Every stored row for these keys, read to the end of the match set. A single
// page would silently miss duplicates that overflow it, which is exactly the
// case this has to clean up.
async function rowsForKeys(db: any, keys: string[]) {
  const rows: any[] = [];
  let cursor: string | null = null;
  for (;;) {
    const page = await db.DigestCandidate.filter(
      { candidate_key: { $in: keys } },
      { sort: 'created_date', limit: READ_PAGE, ...(cursor ? { cursor } : {}) }
    );
    rows.push(...pageRows(page));
    if (!page?.has_more || !page?.next_cursor) return rows;
    cursor = page.next_cursor;
  }
}

async function existingKeys(db: any, keys: string[]) {
  const found = new Set<string>();
  for (let i = 0; i < keys.length; i += KEY_CHUNK) {
    const chunk = keys.slice(i, i + KEY_CHUNK);
    for (const row of await rowsForKeys(db, chunk)) found.add(row.candidate_key);
  }
  return found;
}

// A page written twice by overlapping invocations leaves two rows for one key.
// The earliest row owns the candidate; every other row for that key is removed.
async function collapseDuplicates(db: any, keys: string[]) {
  for (let i = 0; i < keys.length; i += KEY_CHUNK) {
    const chunk = keys.slice(i, i + KEY_CHUNK);
    const grouped = new Map<string, any[]>();
    for (const row of await rowsForKeys(db, chunk)) {
      const list = grouped.get(row.candidate_key) || [];
      list.push(row);
      grouped.set(row.candidate_key, list);
    }
    for (const list of grouped.values()) {
      if (list.length < 2) continue;
      list.sort(byCreated);
      for (const extra of list.slice(1)) await db.DigestCandidate.delete(extra.id);
    }
  }
}

/**
 * Persists one scanned listing page. Idempotent: keys already staged are skipped,
 * so re-running a page after an interruption adds nothing.
 *
 * Throws when the write fails — the caller must then leave the checkpoint where
 * it was, so the page is scanned again instead of being lost.
 */
export async function stageCandidatePage(db: any, runId: string, day: string, listings: any[]) {
  const rows = (listings || []).filter((l) => l && l.id).map((l) => candidateRow(runId, day, l));
  if (!rows.length) return { staged: 0, existing: 0 };

  const keys = rows.map((r) => r.candidate_key);
  const already = await existingKeys(db, keys);
  const missing = rows.filter((r) => !already.has(r.candidate_key));

  if (missing.length) await db.DigestCandidate.bulkCreate(missing);
  // Runs over every key in this page, not only the ones just inserted, so a
  // duplicate left behind by another writer is cleaned up by the next pass too.
  await collapseDuplicates(db, keys);
  return { staged: missing.length, existing: rows.length - missing.length };
}

/**
 * Every candidate staged for one run day. Reads the whole set with cursor
 * pagination; a read error is thrown so the caller can stop rather than send a
 * digest built from a partial set.
 */
export async function loadStagedCandidates(db: any, day: string) {
  const rows: any[] = [];
  const seen = new Set<string>();
  let cursor: string | null = null;

  for (;;) {
    const page = await db.DigestCandidate.filter(
      { run_day: day },
      { sort: 'created_date', limit: READ_PAGE, ...(cursor ? { cursor } : {}) }
    );
    for (const row of pageRows(page)) {
      if (!row.item_id || seen.has(row.candidate_key)) continue;
      seen.add(row.candidate_key);
      rows.push(row);
    }
    if (!page?.has_more || !page?.next_cursor) break;
    cursor = page.next_cursor;
  }
  return rows;
}

// Removes the staged set for one run, once that run can never read it again.
// Scoped to the run id, so a different run for the same day is never touched.
export async function deleteStagedCandidates(db: any, runId: string) {
  if (!runId) return null;
  return db.DigestCandidate.deleteMany({ run_id: runId });
}

// Staged rows for days older than every unfinished run belong to runs that can
// no longer be resumed, so they are dropped instead of accumulating.
export async function purgeStagedCandidates(db: any, beforeDay: string) {
  return db.DigestCandidate.deleteMany({ run_day: { $lt: beforeDay } });
}