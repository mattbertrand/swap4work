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
// A safety ceiling for one run's whole life — NOT a daily budget. A resumed run
// keeps processing members on later invocations (and later days) until every
// member is considered. Reaching this ceiling means the run is not making
// progress and needs a human, so it is reported instead of silently capping.
const MAX_BATCHES_PER_RUN = 4000;
const SEND_SPACING_MS = 250;
const RUN_LEASE_MS = 10 * 60 * 1000;
const PREVIEW_MEMBER_LIMIT = 500;
const CANDIDATE_WINDOW_DAYS = 14;
const LEDGER_LOOKBACK_DAYS = 3;

// Continuation fairness and stuck-run handling.
//
// A continuation invocation advances exactly ONE unfinished run, and the oldest
// eligible run always goes first, so a run interrupted on an earlier day can
// never be starved by newer ones. A run that makes no progress backs off (so a
// failing run steps aside for the tick and lets the next run through) and is
// finally quarantined (needs_attention) so it stops consuming the worker at all.
const FAILURE_BACKOFF_AFTER = 2; // consecutive no-progress attempts before backing off
const FAILURE_QUARANTINE_AFTER = 5; // consecutive no-progress attempts before quarantine
// The base wait is deliberately longer than the 15-minute continuation cadence:
// equal to it, the failing run would be eligible again on the very next tick and
// would never actually step aside for the runs behind it.
const BACKOFF_BASE_MS = 20 * 60 * 1000;
const BACKOFF_MAX_MS = 90 * 60 * 1000;

// A lease-guarded write that matched no row means this worker no longer owns the
// run. Every caller stops immediately: nothing is sent, no local counter is
// treated as saved, and no cleanup runs.
class LeaseLost extends Error {
  constructor(stage: string) {
    super(`lease_lost:${stage}`);
    this.name = 'LeaseLost';
  }
}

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
  runId: string;
  day: string;
  token: string;
  windowStart: string;
  boundary: string;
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
    // Both ends of the range are pinned on the run: nothing created after the
    // run's boundary belongs to this scan, so a listing added mid-scan waits for
    // the next run instead of shifting this one.
    const page = await db.Item.filter(
      { status: 'active', created_date: { $gte: opts.windowStart, $lte: opts.boundary } },
      { sort: '-created_date', limit: LISTING_PAGE, ...(cursor ? { cursor } : {}) }
    );
    const rows = pageRows(page);
    const eligible = rows.filter((listing) => !listing.is_hidden && listing.offerer_id);

    // Persist before advancing: the cursor must never move past data that was
    // not committed, or a resumed run would skip listings it never staged.
    const result = await stageCandidatePage(db, opts.runId, opts.day, eligible);
    staged += result.staged;

    pages += 1;
    scanned += rows.length;
    pageCount += 1;
    const next = page?.next_cursor || null;
    const done = !page?.has_more || !next;

    // Guarded by the lease owner: a worker whose lease was taken over can never
    // move the checkpoint of the run that replaced it. The affected-row count
    // decides whether it worked — a thrown-free update is not a success.
    const checkpoint = await db.DigestRun.updateMany(
      { id: opts.runId, status: 'running', lease_owner: opts.token },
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
    if (checkpoint.updated !== 1) throw new LeaseLost('listing_checkpoint');

    if (done) return { done: true, pages, scanned, staged };
    cursor = next;
    if (pages >= LISTING_SCAN_MAX_PAGES || Date.now() - started > LISTING_SCAN_MAX_MS) {
      return { done: false, pages, scanned, staged };
    }
  }
}

function byCreatedAsc(a: any, b: any) {
  const x = String(a?.created_date || '');
  const y = String(b?.created_date || '');
  if (x !== y) return x < y ? -1 : 1;
  return String(a?.id || '') < String(b?.id || '') ? -1 : 1;
}

/**
 * One DigestRun per Pacific day is the intended lock, but Base44 has no unique
 * constraint, so a race can leave two rows. The canonical run is elected
 * deterministically from the rows that exist — a single completed row, else the
 * row holding the live lease, else the earliest row (ties by id) — and every
 * write below targets its id, so a non-canonical row can never process members,
 * send email, or move a checkpoint. Ambiguity is never resolved by guessing.
 */
function electCanonical(runs: any[]) {
  const completed = runs.filter((r: any) => r.status === 'completed');
  if (completed.length > 1) return { run: null, reason: 'multiple_completed_runs' };
  if (completed.length === 1) return { run: completed[0], reason: null };
  const ordered = runs.slice().sort(byCreatedAsc);
  const nowIso = new Date().toISOString();
  const live = ordered.filter((r: any) => r.lease_expires_at && r.lease_expires_at > nowIso);
  if (live.length > 1) return { run: null, reason: 'ambiguous_live_leases' };
  if (live.length === 1) return { run: live[0], reason: null };
  return { run: ordered[0], reason: null };
}

// Staged candidates may only be dropped for days older than every unfinished
// run, so a run resumed on a later day still finds its own set.
async function purgeFloor(db: any, day: string) {
  let floor = day;
  const running = pageRows(await db.DigestRun.filter({ status: 'running' }));
  for (const row of running) {
    if (row.day && row.day < floor) floor = row.day;
  }
  return floor;
}

async function electAndClaim(db: any, token: string, leaseEnd: string, nowIso: string, runs: any[]) {
  const duplicates = Math.max(0, runs.length - 1);
  const { run: canonical, reason } = electCanonical(runs);
  if (!canonical) return { status: 'conflicted', reason, run: null, duplicates };
  if (canonical.status === 'completed') return { status: 'completed', run: canonical, duplicates };

  const claim = await db.DigestRun.updateMany(
    { id: canonical.id, status: 'running', lease_expires_at: { $lt: nowIso } },
    // last_attempt_at is stamped at claim time, so a worker that dies mid-attempt
    // still starts the run's backoff window instead of being retried immediately.
    { $set: { lease_owner: token, lease_expires_at: leaseEnd, last_attempt_at: nowIso, updated_at: nowIso } }
  );
  if (claim.updated !== 1) return { status: 'busy', run: canonical, duplicates };
  const fresh = pageRows(await db.DigestRun.filter({ id: canonical.id }))[0] || canonical;
  return { status: 'resumed', run: fresh, duplicates };
}

// One DigestRun row per Pacific day is both the run's lock and its checkpoint.
async function claimRun(db, day, token, windowStart) {
  const nowIso = new Date().toISOString();
  const leaseEnd = new Date(Date.now() + RUN_LEASE_MS).toISOString();
  const runs = pageRows(await db.DigestRun.filter({ day }));

  if (!runs.length) {
    try {
      const created = await db.DigestRun.create({
        day,
        status: 'running',
        cursor_skip: 0,
        listing_cursor: null,
        listing_scan_done: false,
        listing_scanned: 0,
        listing_pages: 0,
        candidate_count: 0,
        window_start: windowStart || null,
        boundary_at: null,
        batches: 0,
        processed: 0,
        sent: 0,
        skipped: 0,
        failed: 0,
        held: 0,
        consecutive_failures: 0,
        needs_attention: false,
        blocked_reason: null,
        lease_owner: token,
        lease_expires_at: leaseEnd,
        last_attempt_at: nowIso,
        last_progress_at: nowIso,
        started_at: nowIso,
        updated_at: nowIso,
      });
      return { status: 'claimed', run: created, duplicates: 0 };
    } catch (e) {
      // Two concurrent creates can both succeed: no unique constraint exists.
      // Elect a canonical row from whatever is actually stored.
      const retry = pageRows(await db.DigestRun.filter({ day }));
      if (!retry.length) throw e;
      return electAndClaim(db, token, leaseEnd, nowIso, retry);
    }
  }
  return electAndClaim(db, token, leaseEnd, nowIso, runs);
}

// How long a run waits after `failures` consecutive no-progress attempts.
// 0 or 1 → no wait; then 15 min, 30 min, 60 min (capped).
function backoffMs(failures: number) {
  if (failures < FAILURE_BACKOFF_AFTER) return 0;
  return Math.min(BACKOFF_BASE_MS * 2 ** (failures - FAILURE_BACKOFF_AFTER), BACKOFF_MAX_MS);
}

/**
 * What "the run advanced" means. Every counter that only moves when real work
 * was committed — a staged scan page, a considered member, a delivery outcome —
 * is included; bookkeeping fields (updated_at, lease, last_error) are not, so a
 * run that keeps rewriting the same values is correctly read as stuck.
 */
function progressSignature(run) {
  if (!run) return '';
  return [
    run.status === 'completed' ? 'done' : 'open',
    run.listing_scan_done ? 1 : 0,
    run.listing_scanned || 0,
    run.listing_pages || 0,
    run.candidate_count || 0,
    run.processed || 0,
    run.cursor_skip || 0,
    run.cursor || '',
  ].join('|');
}

// Oldest day first (a run interrupted earlier is never starved by a newer one);
// then whichever waited longest; then a stable tie-break.
function continuationOrder(a, b) {
  const dayCmp = String(a.day || '').localeCompare(String(b.day || ''));
  if (dayCmp !== 0) return dayCmp;
  const aAt = String(a.last_attempt_at || '');
  const bAt = String(b.last_attempt_at || '');
  if (aAt !== bAt) return aAt < bAt ? -1 : 1;
  return byCreatedAsc(a, b);
}

/**
 * Picks the one run a continuation invocation should advance.
 *
 * Eligible = still running, not quarantined, no live lease held by another
 * worker, and not inside its backoff window. Quarantined runs are returned
 * separately so the caller can report them; they are never selected, so a run
 * that needs a human cannot keep consuming the worker.
 */
async function selectContinuationTarget(db: any, nowIso: string) {
  // Unfinished runs are one per interrupted day, so this stays a small set; the
  // oldest 50 by day are the ones that matter for fairness.
  const runs = pageRows(await db.DigestRun.filter({ status: 'running' }, { sort: 'day', limit: 50 }));
  const quarantined = runs.filter((r: any) => r.needs_attention === true);
  const now = Date.parse(nowIso);
  const eligible: any[] = [];

  for (const run of runs) {
    if (run.needs_attention === true) continue;
    // A live lease belongs to another worker.
    if (run.lease_expires_at && Date.parse(run.lease_expires_at) > now) continue;
    const wait = backoffMs(Number(run.consecutive_failures) || 0);
    if (wait > 0 && run.last_attempt_at && Date.parse(run.last_attempt_at) + wait > now) continue;
    eligible.push(run);
  }

  eligible.sort(continuationOrder);
  return { run: eligible[0] || null, quarantined, eligible: eligible.length, running: runs.length };
}

/**
 * Records what one continuation attempt achieved. This is diagnostic state only:
 * it never touches the cursor, the scan checkpoint, the staged candidates or any
 * delivery row, so a run's progress and its successful emails are preserved
 * whatever this writes.
 *
 * Contention is not failure: when another worker holds a live lease the attempt
 * is ignored, so a healthy run is never quarantined because of a race.
 */
async function recordContinuationAttempt(db: any, before: any, token: string, result: any) {
  const runId = result?.run_id || before.id;
  // A different row was claimed (a duplicate for the same day): that row is
  // accounted for when it is itself selected, so nothing is written here.
  if (runId !== before.id) return;

  const after = pageRows(await db.DigestRun.filter({ id: runId }))[0];
  if (!after) return;
  const nowIso = new Date().toISOString();

  if (after.lease_owner && after.lease_owner !== token && after.lease_expires_at && after.lease_expires_at > nowIso) {
    return; // another worker owns the run right now
  }

  if (after.status === 'completed') {
    await db.DigestRun.updateMany(
      { id: runId },
      { $set: { consecutive_failures: 0, needs_attention: false, blocked_reason: null, last_progress_at: nowIso } }
    );
    return;
  }

  if (progressSignature(after) !== progressSignature(before)) {
    await db.DigestRun.updateMany(
      { id: runId },
      { $set: { consecutive_failures: 0, needs_attention: false, blocked_reason: null, last_progress_at: nowIso } }
    );
    return;
  }

  const failures = (Number(after.consecutive_failures) || 0) + 1;
  const reason = String(result?.stopped || result?.skipped || 'no_progress').slice(0, 60);
  await db.DigestRun.updateMany(
    { id: runId },
    {
      $set: {
        consecutive_failures: failures,
        last_attempt_at: nowIso,
        ...(failures >= FAILURE_QUARANTINE_AFTER
          ? { needs_attention: true, blocked_reason: `no_progress_after_${failures}_attempts:${reason}` }
          : {}),
      },
    }
  );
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

// Re-reads the run and only reports success when the persisted row really is
// completed and its scan really finished. Anything else keeps the staged
// candidates in place for recovery.
async function confirmCompleted(db: any, runId: string) {
  if (!runId) return { ok: false, reason: 'run_missing' };
  const run = pageRows(await db.DigestRun.filter({ id: runId }))[0];
  if (!run) return { ok: false, reason: 'run_missing' };
  if (run.status !== 'completed') return { ok: false, reason: 'completion_unconfirmed' };
  if (run.listing_scan_done !== true) return { ok: false, reason: 'scan_not_done' };
  return { ok: true, run };
}

/**
 * Runs one Pacific day's digest, or continues the day the caller selected.
 * Internal: go through runDailyDigest, which owns continuation selection and
 * failure accounting.
 */
async function attemptDigest(base44: any, opts: {
  dryRun?: boolean;
  windowDays?: number;
  resumeOnly?: boolean;
  targetDay?: string;
  targetWindowStart?: string | null;
  token?: string;
} = {}) {
  const db = base44.asServiceRole.entities;
  const windowDays = Math.min(Math.max(Number(opts.windowDays) || CANDIDATE_WINDOW_DAYS, 1), 90);
  const freshWindowStart = new Date(Date.now() - windowDays * 86400000).toISOString();

  if (opts.dryRun === true) {
    const day = pacificDay();
    const scan = await loadCandidates(db, freshWindowStart);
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

  const token = opts.token || newToken();
  let claim;
  if (opts.resumeOnly === true) {
    // Continue exactly the Pacific day the caller selected (the oldest eligible
    // run), and never create one: only the daily workflow starts a run, so a
    // late or next-day resume can never begin a second daily digest.
    if (!opts.targetDay) return { success: true, skipped: 'nothing_to_resume', has_more: false };
    claim = await claimRun(db, opts.targetDay, token, opts.targetWindowStart || freshWindowStart);
  } else {
    claim = await claimRun(db, pacificDay(), token, freshWindowStart);
  }

  const day = claim.run?.day || opts.targetDay || pacificDay();
  const runId = claim.run?.id || null;

  if (claim.status === 'completed') {
    return { success: true, day, run_id: runId, already_completed: true, has_more: false };
  }
  if (claim.status === 'busy') {
    return { success: true, day, run_id: runId, skipped: 'another_run_in_progress', has_more: false };
  }
  if (claim.status === 'conflicted') {
    // Two rows for one day that cannot be resolved from the data: fail closed
    // and leave both exactly as they are for a human to inspect.
    return {
      success: true,
      day,
      stopped: 'run_conflict',
      conflict: claim.reason,
      duplicate_runs: claim.duplicates || 0,
      has_more: true,
    };
  }

  let run = claim.run;
  const duplicateRuns = claim.duplicates || 0;

  // Staged candidates may only be dropped for days older than every unfinished
  // run, so a run resumed on a later day still finds its own set.
  try {
    await purgeStagedCandidates(db, await purgeFloor(db, day));
  } catch (e) {
    // Housekeeping only: it never blocks the run.
  }

  // Both bounds of the scan are pinned on the run, so a resumed invocation
  // paginates exactly the range the scan started with. A pin that cannot be
  // written means the lease moved on, so nothing is scanned under a guess.
  let scanWindow = run.window_start || null;
  let boundary = run.boundary_at || null;
  if (!scanWindow || !boundary) {
    scanWindow = scanWindow || freshWindowStart;
    boundary = boundary || new Date().toISOString();
    const pin = await db.DigestRun.updateMany(
      { id: runId, status: 'running', lease_owner: token },
      { $set: { window_start: scanWindow, boundary_at: boundary, updated_at: new Date().toISOString() } }
    );
    if (pin.updated !== 1) {
      return { success: true, day, run_id: runId, stopped: 'lease_lost', stage: 'window_pin', has_more: true };
    }
  }

  // Step 1: finish the listing scan, one durably staged page at a time. Each
  // page's candidates are written before the checkpoint moves, so a resumed run
  // continues from the last committed page with everything it already collected.
  if (!run.listing_scan_done) {
    let scan;
    try {
      scan = await stageListingScan(db, {
        runId,
        day,
        token,
        windowStart: scanWindow,
        boundary,
        startCursor: run.listing_cursor,
        startScanned: run.listing_scanned,
        startPages: run.listing_pages,
      });
    } catch (e) {
      if (e instanceof LeaseLost) {
        return {
          success: true,
          day,
          run_id: runId,
          stopped: 'lease_lost',
          stage: e.message,
          has_more: true,
        };
      }
      return {
        success: true,
        day,
        run_id: runId,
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
      const release = await db.DigestRun.updateMany(
        { id: runId, status: 'running', lease_owner: token },
        { $set: { lease_expires_at: new Date().toISOString() } }
      );
      return {
        success: true,
        day,
        run_id: runId,
        stopped: 'listing_scan_incomplete',
        listing_scanned: scan.scanned,
        pages_this_invocation: scan.pages,
        candidates_staged: scan.staged,
        lease_released: release.updated === 1,
        has_more: true,
      };
    }
  }

  // Re-read the run: it holds the scan checkpoint written above, and confirms the
  // lease is still ours before a single member is processed.
  run = pageRows(await db.DigestRun.filter({ id: runId }))[0];
  if (!run || run.lease_owner !== token) {
    return { success: true, day, run_id: runId, stopped: 'lease_lost', stage: 'pre_member', has_more: true };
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
  // run's cumulative count (used only by the safety ceiling), so comparing it
  // here would stop every resumed invocation immediately and no run past the
  // first invocation's budget could ever finish.
  let batchesThisInvocation = 0;
  let processed = run.processed || 0;
  let sent = run.sent || 0;
  let skipped = run.skipped || 0;
  let failed = run.failed || 0;
  let held = run.held || 0;
  let lastError = run.last_error || null;
  const startedAt = Date.now();
  let hasMore = true;

  // Conditional on the lease owner, and its affected-row count decides whether
  // the step succeeded. A write that matched no row means the run moved on
  // without us, so nothing local is treated as saved.
  const saveProgress = async (finished: boolean) => {
    const nowIso = new Date().toISOString();
    const res = await db.DigestRun.updateMany(
      { id: runId, status: 'running', lease_owner: token },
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
    return res.updated === 1;
  };

  for (;;) {
    const outOfTime = Date.now() - startedAt > MAX_RUNTIME_MS;
    const batchCap = batchesThisInvocation >= MAX_BATCHES_PER_INVOCATION;
    const runCap = batches >= MAX_BATCHES_PER_RUN;
    if (runCap) {
      // The run's safety ceiling is spent while members remain: stay resumable,
      // never completed, and leave a diagnostic for a human.
      lastError = 'run_batch_ceiling_reached';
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
    let saved = false;
    try {
      saved = await saveProgress(false);
    } catch (e) {
      // The checkpoint is the only thing keeping a resumed run honest: stop.
      return { success: true, day, run_id: runId, stopped: 'checkpoint_failed', has_more: false, sent, skipped, failed, held };
    }
    if (!saved) {
      // The checkpoint did not land: this worker no longer owns the run, so its
      // local progress is discarded instead of being treated as saved.
      return {
        success: true,
        day,
        run_id: runId,
        stopped: 'lease_lost',
        stage: 'member_checkpoint',
        has_more: true,
        sent,
        skipped,
        failed,
        held,
      };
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

  let finalSaved = false;
  try {
    finalSaved = await saveProgress(!hasMore);
  } catch (e) {
    return { success: true, day, run_id: runId, stopped: 'checkpoint_failed', has_more: true, sent, skipped, failed, held };
  }
  if (!finalSaved) {
    return {
      success: true,
      day,
      run_id: runId,
      stopped: 'lease_lost',
      stage: 'final_checkpoint',
      has_more: true,
      sent,
      skipped,
      failed,
      held,
    };
  }

  let cleanup = 'not_attempted';
  if (!hasMore) {
    // Completion is only trusted once the persisted row says so. The conditional
    // update may have matched nothing, and deleting staged candidates on an
    // unconfirmed completion would destroy another worker's recovery data.
    const confirmed = await confirmCompleted(db, runId);
    if (!confirmed.ok) {
      return {
        success: true,
        day,
        run_id: runId,
        stopped: confirmed.reason,
        diagnostic: `completion_unconfirmed:${day}:${runId}`,
        has_more: true,
        sent,
        skipped,
        failed,
        held,
      };
    }
    try {
      // Scoped to this run, so a different run for the same day keeps its rows.
      await deleteStagedCandidates(db, runId);
      cleanup = 'deleted';
    } catch (e) {
      // The run is already completed; leftovers are purged by a later run and a
      // cleanup failure can never reopen the run or resend a successful email.
      cleanup = 'failed';
    }
  }

  return {
    success: true,
    day,
    run_id: runId,
    batches,
    members_considered: processed,
    candidates: candidates.length,
    listing_scan_done: true,
    listing_scanned: run.listing_scanned || candidates.length,
    duplicate_runs: duplicateRuns,
    cleanup,
    sent,
    skipped,
    failed,
    held,
    has_more: hasMore,
    last_error: lastError,
  };
}

/**
 * The digest entry point.
 *
 * The daily workflow starts a run; every continuation invocation advances
 * exactly one unfinished run. Selection is oldest-first, so a run interrupted on
 * an earlier day is never starved by newer ones, and a run that repeatedly makes
 * no progress backs off — letting the next eligible run through — and is finally
 * quarantined (needs_attention) so it stops consuming the worker at all.
 *
 * Nothing here resets, discards or completes an incomplete run: a quarantined
 * run keeps its cursor, scan checkpoint, staged candidates and delivery ledger
 * rows, so clearing `needs_attention` and `consecutive_failures` resumes it
 * exactly where it stopped.
 */
export async function runDailyDigest(base44: any, opts: {
  dryRun?: boolean;
  windowDays?: number;
  resumeOnly?: boolean;
} = {}) {
  if (opts.dryRun === true || opts.resumeOnly !== true) return attemptDigest(base44, opts);

  const db = base44.asServiceRole.entities;
  const nowIso = new Date().toISOString();
  const selection = await selectContinuationTarget(db, nowIso);
  const quarantined = selection.quarantined
    .map((r) => ({ day: r.day, reason: r.blocked_reason || 'needs_attention' }))
    .slice(0, 10);
  const report = {
    unfinished_runs: selection.running,
    ...(quarantined.length ? { quarantined_runs: quarantined } : {}),
  };

  if (!selection.run) {
    // Idling is correct when every unfinished run is either held by another
    // worker, inside its backoff window, or waiting for a human.
    return {
      success: true,
      skipped: selection.running ? 'no_eligible_run' : 'nothing_to_resume',
      has_more: false,
      ...report,
    };
  }

  const before = selection.run;
  const token = newToken();
  const result = await attemptDigest(base44, {
    windowDays: opts.windowDays,
    resumeOnly: true,
    targetDay: before.day,
    targetWindowStart: before.window_start || null,
    token,
  });

  try {
    await recordContinuationAttempt(db, before, token, result);
  } catch (e) {
    // Diagnostics only: accounting can never change what was delivered.
  }

  return { ...result, eligible_runs: selection.eligible, ...report };
}