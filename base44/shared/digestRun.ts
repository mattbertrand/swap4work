// Daily marketplace digest: which members get an email today, and the resumable
// run that sends them.
//
// One email per member per Pacific calendar day, containing the newest active
// listings that match the member's own "City, ST" area (or the same 50-mile
// radius the Browse page offers). The EmailDelivery row for
// `digest:<userId>:<day>` is that member's day lock: running the job twice
// cannot send twice, and a member with no relevant listings gets no email.
//
// The run itself is checkpointed in DigestRun, one row per Pacific day. Every
// invocation resumes after the last member it finished, so an interrupted run
// continues instead of skipping the rest of the community, and an overlapping
// invocation cannot start while the current lease is live.
//
// The listing scan is checkpointed the same way, and its results are persisted
// (DigestCandidate) rather than kept only in memory: each scanned page is written
// before the cursor advances, so a run that stops mid-scan resumes from the last
// committed page with every listing it had already collected still available.
//
// The app allows 140 entity requests per minute per caller, so a run does not
// read per member: block lists, moderation flags and recent digest history are
// loaded once per invocation, and a rate-limit error stops the run at the last
// finished member so the continuation workflow can pick it up.

import { digestAreas, matchesMember, digestVariables, MAX_DIGEST_LISTINGS } from './digest.ts';
import { loadEmailRecipient, preferenceAllows, deliverTemplate, newToken } from './email.ts';
import {
  stageCandidatePage,
  loadStagedCandidates,
  listingFromCandidate,
  deleteStagedCandidates,
  purgeStagedCandidates,
} from './digestCandidates.ts';

const MEMBER_PAGE = 50;
const LISTING_PAGE = 200;
// The listing scan is a work budget per invocation, not a cap on the dataset:
// when it is reached the scan stops, the cursor is saved and the run stays
// resumable — a partial scan is never treated as the whole listing set.
const LISTING_SCAN_MAX_PAGES = 60;
const LISTING_SCAN_MAX_MS = 45000;
// A request is cut at 5 minutes; stop well inside it and let the continuation
// workflow resume from the checkpoint.
const MAX_RUNTIME_MS = 180000;
const MAX_BATCHES_PER_INVOCATION = 2;
const MAX_BATCHES_PER_DAY = 40;
const SEND_SPACING_MS = 250;
const RUN_LEASE_MS = 10 * 60 * 1000;
const PREVIEW_MEMBER_LIMIT = 500;
const CANDIDATE_WINDOW_DAYS = 14;
const LEDGER_LOOKBACK_DAYS = 3;

// Documented fallback for delivery time: the marketplace operates in California,
// so the digest day and the 9:00 AM send are both evaluated in Pacific time.
export function pacificDay(date = new Date()) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Los_Angeles',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(date);
}

export function pacificHour(date = new Date()) {
  return Number(
    new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/Los_Angeles',
      hour: 'numeric',
      hour12: false,
    }).format(date)
  );
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function pageRows(page) {
  return Array.isArray(page) ? page : (page?.items || []);
}

function isRateLimit(err) {
  return /rate limit/i.test(String(err?.message || err || ''));
}

async function eachPage(db, entity, query, sort, limit, handle) {
  let cursor = null;
  for (;;) {
    const page = await db[entity].filter(query, { sort, limit, ...(cursor ? { cursor } : {}) });
    await handle(pageRows(page));
    if (!page?.has_more || !page?.next_cursor) return;
    cursor = page.next_cursor;
  }
}

// Blocks in both directions, read once per run. Throws if it cannot be read:
// the caller then stops instead of mailing a blocked member's listing.
async function loadBlockIndex(db) {
  const blocked = new Map();
  const add = (from, to) => {
    if (!from || !to) return;
    if (!blocked.has(from)) blocked.set(from, new Set());
    blocked.get(from).add(to);
  };
  await eachPage(db, 'BlockedUser', {}, '-created_date', 200, async (rows) => {
    for (const row of rows) {
      add(row.blocker_id, row.blocked_id);
      add(row.blocked_id, row.blocker_id);
    }
  });
  return blocked;
}

// Moderation flags, read once per run.
async function loadModerationIndex(db) {
  const flagged = new Set();
  await eachPage(db, 'ModerationStatus', {}, '-created_date', 200, async (rows) => {
    for (const row of rows) {
      if (row.is_banned || row.is_suspended) flagged.add(row.user_id);
    }
  });
  return flagged;
}

// Today's per-member locks and each member's last successful digest, read once.
async function loadDigestLedger(db) {
  const since = new Date(Date.now() - LEDGER_LOOKBACK_DAYS * 86400000).toISOString();
  const seenKeys = new Set();
  const lastSent = new Map();
  await eachPage(
    db,
    'EmailDelivery',
    { event_type: 'digest', created_date: { $gte: since } },
    '-created_date',
    200,
    async (rows) => {
      for (const row of rows) {
        if (row.dedupe_key) seenKeys.add(row.dedupe_key);
        if (row.status === 'sent' && row.sent_at && row.user_id) {
          const previous = lastSent.get(row.user_id);
          if (!previous || row.sent_at > previous) lastSent.set(row.user_id, row.sent_at);
        }
      }
    }
  );
  return { seenKeys, lastSent };
}

// Every eligible listing in the window, read with Base44 cursor pagination until
// the end of the dataset. `complete: false` means the invocation's scan budget
// ran out: the caller must not process members, must not mark the run completed,
// and must keep it resumable.
async function loadCandidates(db, windowStart, opts: { onProgress?: Function } = {}) {
  const started = Date.now();
  const all: any[] = [];
  let cursor: string | null = null;
  let pages = 0;

  for (;;) {
    const page = await db.Item.filter(
      { status: 'active', created_date: { $gte: windowStart } },
      { sort: '-created_date', limit: LISTING_PAGE, ...(cursor ? { cursor } : {}) }
    );
    for (const listing of pageRows(page)) {
      if (listing.is_hidden || !listing.offerer_id) continue;
      all.push(listing);
    }
    pages += 1;
    cursor = page?.next_cursor || null;
    const done = !page?.has_more || !cursor;

    if (opts.onProgress) {
      await opts.onProgress({ cursor: done ? null : cursor, scanned: all.length, pages });
    }
    if (done) return { candidates: all, complete: true, pages, cursor: null };
    if (pages >= LISTING_SCAN_MAX_PAGES || Date.now() - started > LISTING_SCAN_MAX_MS) {
      return { candidates: all, complete: false, pages, cursor };
    }
  }
}

// A listing picked earlier in the run can be cancelled or hidden before this
// member's email goes out, so the chosen ones are re-read just before sending.
async function revalidateListings(db, listings) {
  const ids = listings.map((l) => l.id);
  if (!ids.length) return [];
  const fresh = await db.Item.filter({ id: { $in: ids } });
  const usable = new Map();
  for (const row of pageRows(fresh)) {
    if (row.status === 'active' && !row.is_hidden) usable.set(row.id, row);
  }
  return listings.map((l) => usable.get(l.id)).filter(Boolean);
}

// One committed scan step. Reads one page of the eligible listing set, persists
// that page's candidates, and only then moves the DigestRun checkpoint. If the
// write throws, the cursor stays where it was and the page is scanned again next
// time rather than being skipped; if the invocation's page/time budget runs out,
// the checkpoint is already durable and the next invocation continues from it.
async function stageListingScan(db, opts: {
  day: string;
  token: string;
  windowStart: string;
  startCursor?: string | null;
  startScanned?: number;
  startPages?: number;
}) {
  const started = Date.now();
  let cursor = opts.startCursor || null;
  let scanned = Number(opts.startScanned) || 0;
  let pageCount = Number(opts.startPages) || 0;
  let pages = 0;
  let staged = 0;

  for (;;) {
    const page = await db.Item.filter(
      { status: 'active', created_date: { $gte: opts.windowStart } },
      { sort: '-created_date', limit: LISTING_PAGE, ...(cursor ? { cursor } : {}) }
    );
    const rows = pageRows(page);
    const eligible = rows.filter((listing) => !listing.is_hidden && listing.offerer_id);

    // Persist before advancing: the cursor must never move past data that was
    // not committed, or a resumed run would skip listings it never staged.
    const result = await stageCandidatePage(db, opts.day, eligible);
    staged += result.staged;

    pages += 1;
    scanned += rows.length;
    pageCount += 1;
    const next = page?.next_cursor || null;
    const done = !page?.has_more || !next;

    // Guarded by the lease owner: a worker whose lease was taken over can never
    // move the checkpoint of the run that replaced it.
    await db.DigestRun.updateMany(
      { day: opts.day, status: 'running', lease_owner: opts.token },
      {
        $set: {
          listing_cursor: done ? null : next,
          listing_scan_done: done,
          listing_scanned: scanned,
          listing_pages: pageCount,
          updated_at: new Date().toISOString(),
        },
      }
    );

    if (done) return { done: true, pages, scanned, staged };
    cursor = next;
    if (pages >= LISTING_SCAN_MAX_PAGES || Date.now() - started > LISTING_SCAN_MAX_MS) {
      return { done: false, pages, scanned, staged };
    }
  }
}

// One DigestRun row per Pacific day is both the run's lock and its checkpoint.
async function claimRun(db, day, token, windowStart) {
  const nowIso = new Date().toISOString();
  const leaseEnd = new Date(Date.now() + RUN_LEASE_MS).toISOString();
  let run = (await db.DigestRun.filter({ day }))[0];

  if (run?.status === 'completed') return { status: 'completed', run };
  if (!run) {
    try {
      run = await db.DigestRun.create({
        day,
        status: 'running',
        cursor_skip: 0,
        listing_cursor: null,
        listing_scan_done: false,
        listing_scanned: 0,
        listing_pages: 0,
        candidate_count: 0,
        window_start: windowStart || null,
        batches: 0,
        processed: 0,
        sent: 0,
        skipped: 0,
        failed: 0,
        held: 0,
        lease_owner: token,
        lease_expires_at: leaseEnd,
        started_at: nowIso,
        updated_at: nowIso,
      });
      return { status: 'claimed', run };
    } catch (e) {
      run = (await db.DigestRun.filter({ day }))[0];
      if (!run) throw e;
    }
  }

  const claim = await db.DigestRun.updateMany(
    { day, status: 'running', lease_expires_at: { $lt: nowIso } },
    { $set: { lease_owner: token, lease_expires_at: leaseEnd, updated_at: nowIso } }
  );
  if (claim.updated !== 1) return { status: 'busy', run };
  run = (await db.DigestRun.filter({ day }))[0];
  return { status: 'resumed', run };
}

/**
 * Returns { kind: 'sent' | 'skipped' | 'failed', reason, stop }.
 * `stop` means the run must not advance past this member.
 */
async function processMember(base44, db, member, context) {
  const { candidates, day, blockedIndex, flagged, seenKeys, lastSent } = context;

  if (flagged.has(member.id)) return { kind: 'skipped', reason: 'ineligible' };
  if (!preferenceAllows(member, 'marketing_digest')) return { kind: 'skipped', reason: 'preference' };

  const areas = digestAreas(member);
  const hasCoords = Number.isFinite(Number(member.latitude)) && Number.isFinite(Number(member.longitude));
  if (areas.size === 0 && !hasCoords) {
    // No usable location: no digest rather than an invented one.
    return { kind: 'skipped', reason: 'no_location' };
  }

  const dedupeKey = `digest:${member.id}:${day}`;
  if (seenKeys.has(dedupeKey)) return { kind: 'skipped', reason: 'already_handled' };

  const blocked = blockedIndex.get(member.id) || new Set();
  let since = new Date(Date.now() - 86400000).toISOString();
  const previous = lastSent.get(member.id);
  if (previous && previous > since) since = previous;

  let relevant = candidates
    .filter((listing) => listing.created_date >= since)
    .filter((listing) => listing.offerer_id !== member.id && !blocked.has(listing.offerer_id))
    .filter((listing) => matchesMember(listing, member, areas))
    .slice(0, MAX_DIGEST_LISTINGS);

  if (relevant.length === 0) {
    try {
      await db.EmailDelivery.create({
        dedupe_key: dedupeKey,
        user_id: member.id,
        recipient_email: member.email,
        event_type: 'digest',
        category: 'marketing_digest',
        status: 'skipped',
        outcome: 'suppressed',
        send_state: 'none',
        attempts: 0,
        skip_reason: 'nothing_relevant',
        language: member.language === 'es' ? 'es' : 'en',
      });
    } catch (e) {
      if (isRateLimit(e)) return { kind: 'failed', reason: 'rate_limited', stop: true };
      return { kind: 'failed', reason: 'lock_write_failed', stop: true };
    }
    seenKeys.add(dedupeKey);
    return { kind: 'skipped', reason: 'nothing_relevant' };
  }

  // Fresh read immediately before this member's send: a preference or
  // suspension saved while the batch is running is honoured here.
  const fresh = await loadEmailRecipient(db, member.id);
  if (!fresh.user) return { kind: 'skipped', reason: fresh.reason };
  if (!preferenceAllows(fresh.user, 'marketing_digest')) return { kind: 'skipped', reason: 'preference' };

  relevant = await revalidateListings(db, relevant);
  if (relevant.length === 0) return { kind: 'skipped', reason: 'nothing_available' };

  const variables = digestVariables(fresh.lang, relevant);
  const result = await deliverTemplate(base44, {
    dedupeKey,
    userId: member.id,
    eventType: 'digest',
    category: 'marketing_digest',
    templateName: 'DailyDigest',
    variables,
    recipient: fresh.user,
    payload: { day, listing_ids: relevant.map((l) => l.id) },
  });

  if (result.status === 'sent') {
    seenKeys.add(dedupeKey);
    return { kind: 'sent' };
  }
  if (result.status === 'held') {
    seenKeys.add(dedupeKey);
    return { kind: 'held', reason: result.reason };
  }
  if (result.status === 'failed') return { kind: 'failed', reason: result.reason };
  return { kind: 'skipped', reason: result.reason };
}

// Read-only preview for an administrator: no ledger rows, no sends.
async function preview(base44, db, candidates, day) {
  const members = [];
  for (let skip = 0; members.length < PREVIEW_MEMBER_LIMIT; skip += MEMBER_PAGE) {
    const page = await db.User.filter({}, 'created_date', MEMBER_PAGE, skip);
    members.push(...page);
    if (page.length < MEMBER_PAGE) break;
  }
  let blockedIndex = new Map();
  let flagged = new Set();
  try {
    blockedIndex = await loadBlockIndex(db);
    flagged = await loadModerationIndex(db);
  } catch (e) {
    blockedIndex = new Map();
    flagged = new Set();
  }
  const seenKeys = new Set();
  const lastSent = new Map();
  const since = new Date(Date.now() - 86400000).toISOString();

  let eligible = 0;
  let sample = null;
  for (const member of members) {
    if (!member.email || flagged.has(member.id)) continue;
    if (!preferenceAllows(member, 'marketing_digest')) continue;
    const areas = digestAreas(member);
    const hasCoords = Number.isFinite(Number(member.latitude)) && Number.isFinite(Number(member.longitude));
    if (areas.size === 0 && !hasCoords) continue;
    const blocked = blockedIndex.get(member.id) || new Set();
    const relevant = candidates
      .filter((listing) => listing.created_date >= since)
      .filter((listing) => listing.offerer_id !== member.id && !blocked.has(listing.offerer_id))
      .filter((listing) => matchesMember(listing, member, areas))
      .slice(0, MAX_DIGEST_LISTINGS);
    if (!relevant.length) continue;
    eligible += 1;
    if (!sample) {
      sample = {
        user_id: member.id,
        listings: relevant.map((l) => l.id),
        language: member.language === 'es' ? 'es' : 'en',
        variables: digestVariables(member.language === 'es' ? 'es' : 'en', relevant),
      };
    }
  }
  return {
    success: true,
    day,
    dry_run: true,
    members_considered: members.length,
    candidates: candidates.length,
    listing_scan_done: true,
    eligible,
    report: sample ? [sample] : [],
  };
}

/**
 * Runs (or resumes) one Pacific day's digest. Returns a plain result object.
 */
export async function runDailyDigest(base44: any, opts: { dryRun?: boolean; windowDays?: number } = {}) {
  const db = base44.asServiceRole.entities;
  const day = pacificDay();
  const windowDays = Math.min(Math.max(Number(opts.windowDays) || CANDIDATE_WINDOW_DAYS, 1), 90);
  const windowStart = new Date(Date.now() - windowDays * 86400000).toISOString();

  if (opts.dryRun === true) {
    const scan = await loadCandidates(db, windowStart);
    if (!scan.complete) {
      // A preview over a partial listing set would be misleading: report the
      // incomplete scan instead of an eligibility number.
      return {
        success: true,
        day,
        dry_run: true,
        stopped: 'listing_scan_incomplete',
        candidates: scan.candidates.length,
        has_more: true,
      };
    }
    return preview(base44, db, scan.candidates, day);
  }

  const token = newToken();
  const claim = await claimRun(db, day, token, windowStart);
  if (claim.status === 'completed') {
    return { success: true, day, already_completed: true, has_more: false };
  }
  if (claim.status === 'busy') {
    return { success: true, day, skipped: 'another_run_in_progress', has_more: false };
  }
  // The day's work budget is already spent: report it without paying for
  // another listing scan, and leave the run resumable rather than completed.
  if ((claim.run?.batches || 0) >= MAX_BATCHES_PER_DAY) {
    return { success: true, day, stopped: 'batch_cap_reached', has_more: true };
  }

  let run = claim.run;

  // Staged candidates for earlier days belong to runs that can no longer be
  // resumed: drop them so the staging table stays bounded.
  try {
    await purgeStagedCandidates(db, day);
  } catch (e) {
    // Housekeeping only: it never blocks the run.
  }

  // The scan window is pinned on the run so a resumed invocation paginates
  // exactly the query the scan started with.
  let scanWindow = run.window_start || null;
  if (!scanWindow) {
    scanWindow = windowStart;
    try {
      await db.DigestRun.updateMany(
        { day, status: 'running' },
        { $set: { window_start: scanWindow, updated_at: new Date().toISOString() } }
      );
    } catch (e) {
      // Falling back to the freshly computed window only shifts the scan by minutes.
    }
  }

  // Step 1: finish the listing scan, one durably staged page at a time. Each
  // page's candidates are written before the checkpoint moves, so a resumed run
  // continues from the last committed page with everything it already collected.
  if (!run.listing_scan_done) {
    let scan;
    try {
      scan = await stageListingScan(db, {
        day,
        token,
        windowStart: scanWindow,
        startCursor: run.listing_cursor,
        startScanned: run.listing_scanned,
        startPages: run.listing_pages,
      });
    } catch (e) {
      return {
        success: true,
        day,
        stopped: isRateLimit(e) ? 'listing_rate_limited' : 'listing_staging_failed',
        last_error: String(e?.message || e).slice(0, 200),
        listing_cursor: run.listing_cursor || null,
        has_more: true,
      };
    }
    if (!scan.done) {
      // The checkpoint is already committed, so hand the lease back instead of
      // holding it: the continuation invocation picks the scan up at its next
      // tick rather than waiting for the lease to lapse. claimRun still admits
      // exactly one worker at a time.
      try {
        await db.DigestRun.updateMany(
          { day, status: 'running', lease_owner: token },
          { $set: { lease_expires_at: new Date().toISOString() } }
        );
      } catch (e) {
        // Worst case the continuation waits for the lease to lapse.
      }
      return {
        success: true,
        day,
        stopped: 'listing_scan_incomplete',
        listing_scanned: scan.scanned,
        pages_this_invocation: scan.pages,
        candidates_staged: scan.staged,
        has_more: true,
      };
    }
  }

  // Re-read the run: it holds the scan checkpoint written above, and confirms the
  // lease is still ours before a single member is processed.
  run = (await db.DigestRun.filter({ day }))[0];
  if (!run || run.lease_owner !== token) {
    return { success: true, day, stopped: 'lease_lost', has_more: true };
  }

  // Step 2: rebuild the complete candidate set from what the scan staged, across
  // every invocation that took part in it.
  let candidates;
  try {
    candidates = (await loadStagedCandidates(db, day)).map(listingFromCandidate);
  } catch (e) {
    return {
      success: true,
      day,
      stopped: 'candidate_read_failed',
      last_error: String(e?.message || e).slice(0, 200),
      has_more: true,
    };
  }

  // Read once per invocation instead of once per member: the app allows 140
  // entity requests per minute. If either index cannot be read the run stops
  // before writing anything, so no digest goes out with unknown exclusions.
  let blockedIndex;
  let flagged;
  let seenKeys;
  let lastSent;
  try {
    blockedIndex = await loadBlockIndex(db);
    flagged = await loadModerationIndex(db);
    const ledger = await loadDigestLedger(db);
    seenKeys = ledger.seenKeys;
    lastSent = ledger.lastSent;
  } catch (e) {
    return {
      success: true,
      day,
      stopped: 'index_unavailable',
      last_error: String(e?.message || e).slice(0, 200),
      has_more: false,
    };
  }

  const context = { candidates, day, blockedIndex, flagged, seenKeys, lastSent };
  let skip = run.cursor_skip || 0;
  let lastCursor = run.cursor || null;
  let batches = run.batches || 0;
  // The per-invocation budget is measured on THIS invocation. `batches` is the
  // run's cumulative count (used by the daily cap), so comparing it here would
  // stop every resumed invocation immediately and no run past the first
  // invocation's budget could ever finish.
  let batchesThisInvocation = 0;
  let processed = run.processed || 0;
  let sent = run.sent || 0;
  let skipped = run.skipped || 0;
  let failed = run.failed || 0;
  let held = run.held || 0;
  let lastError = run.last_error || null;
  const startedAt = Date.now();
  let hasMore = true;

  const saveProgress = async (finished: boolean) => {
    const nowIso = new Date().toISOString();
    await db.DigestRun.updateMany(
      { day, status: 'running', lease_owner: token },
      {
        $set: {
          cursor_skip: skip,
          cursor: lastCursor,
          listing_cursor: null,
          listing_scan_done: true,
          listing_scanned: run.listing_scanned || candidates.length,
          candidate_count: candidates.length,
          batches,
          processed,
          sent,
          skipped,
          failed,
          held,
          lease_expires_at: new Date(Date.now() + RUN_LEASE_MS).toISOString(),
          updated_at: nowIso,
          last_error: lastError,
          ...(finished ? { status: 'completed', finished_at: nowIso } : {}),
        },
      }
    );
  };

  for (;;) {
    const outOfTime = Date.now() - startedAt > MAX_RUNTIME_MS;
    const batchCap = batchesThisInvocation >= MAX_BATCHES_PER_INVOCATION;
    const dayCap = batches >= MAX_BATCHES_PER_DAY;
    if (dayCap) {
      // The daily work budget is spent while members remain, so the run must
      // stay resumable and must never be recorded as completed.
      lastError = 'batch_cap_reached';
      hasMore = true;
      break;
    }
    if (outOfTime || batchCap) {
      hasMore = true;
      break;
    }

    let members;
    try {
      members = await db.User.filter({}, 'created_date', MEMBER_PAGE, skip);
    } catch (e) {
      lastError = isRateLimit(e) ? 'rate_limited' : 'member_read_failed';
      hasMore = true;
      break;
    }
    if (!members.length) {
      hasMore = false;
      break;
    }

    let halt = false;
    for (const member of members) {
      if (Date.now() - startedAt > MAX_RUNTIME_MS) {
        halt = true;
        break;
      }
      let outcome;
      try {
        outcome = await processMember(base44, db, member, context);
      } catch (e) {
        outcome = isRateLimit(e)
          ? { kind: 'failed', reason: 'rate_limited', stop: true }
          : { kind: 'failed', reason: 'exception' };
      }

      if (outcome.stop) {
        // Leave this member unprocessed so the next invocation starts here.
        lastError = outcome.reason;
        halt = true;
        break;
      }

      processed += 1;
      if (outcome.kind === 'sent') {
        sent += 1;
        await sleep(SEND_SPACING_MS);
      } else if (outcome.kind === 'held') {
        held += 1;
      } else if (outcome.kind === 'failed') {
        failed += 1;
        lastError = `member_${outcome.reason}`;
      } else {
        skipped += 1;
      }
      skip += 1;
      lastCursor = member.id;
    }

    batches += 1;
    batchesThisInvocation += 1;
    try {
      await saveProgress(false);
    } catch (e) {
      // The checkpoint is the only thing keeping a resumed run honest: stop.
      return { success: true, day, stopped: 'checkpoint_failed', has_more: false, sent, skipped, failed, held };
    }

    if (halt) {
      hasMore = true;
      break;
    }
    if (members.length < MEMBER_PAGE) {
      hasMore = false;
      break;
    }
  }

  await saveProgress(!hasMore);

  if (!hasMore) {
    // The run can never be resumed, so its staged candidates are never read again.
    try {
      await deleteStagedCandidates(db, day);
    } catch (e) {
      // Leftovers are purged by the next day's run.
    }
  }

  return {
    success: true,
    day,
    batches,
    members_considered: processed,
    candidates: candidates.length,
    listing_scan_done: true,
    listing_scanned: run.listing_scanned || candidates.length,
    sent,
    skipped,
    failed,
    held,
    has_more: hasMore,
    last_error: lastError,
  };
}