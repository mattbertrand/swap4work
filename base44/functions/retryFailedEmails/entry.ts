import { createClientFromRequest } from 'npm:@base44/sdk@0.8.54';
import { retryDelivery, recoverStaleClaims, MAX_ATTEMPTS } from '../../shared/email.ts';

// Bounded retry sweep for failed transactional emails.
//
// Runs from the scheduled retry workflow. It first recovers rows whose worker
// stopped holding a live lease, then retries only rows marked `retryable`:
//
//  - every row is claimed with an atomic conditional update, so two overlapping
//    sweeps can never send the same row twice;
//  - a row whose provider call had already started is never retried — it is
//    held for an administrator, because the provider may have accepted it;
//  - digests and community announcements are never retried: they are dated
//    marketing sends, and a late copy would duplicate the next one.
const QUIET_PERIOD_MS = 10 * 60 * 1000;
const BATCH = 25;
const NEVER_RETRY = new Set(['digest', 'community']);

export default async function (req) {
  try {
    const base44 = createClientFromRequest(req);
    const caller = await base44.auth.me().catch((e) => (e.status === 401 ? null : Promise.reject(e)));
    if (!caller) return Response.json({ error: 'Unauthorized' }, { status: 401 });
    if (caller.role !== 'admin') return Response.json({ error: 'Forbidden' }, { status: 403 });

    const db = base44.asServiceRole.entities;
    const recovery = await recoverStaleClaims(db, BATCH);

    const cutoff = new Date(Date.now() - QUIET_PERIOD_MS).toISOString();
    const page = await db.EmailDelivery.filter(
      { status: 'failed', outcome: 'retryable' },
      { sort: 'last_attempt_at', limit: BATCH }
    );
    const pageRows = Array.isArray(page) ? page : (page?.items || []);
    const rows = pageRows.filter((row) =>
      !NEVER_RETRY.has(row.event_type) &&
      (row.attempts || 0) < MAX_ATTEMPTS &&
      (!row.last_attempt_at || row.last_attempt_at <= cutoff) &&
      ((row.payload?.copy && row.payload?.linkPath) || row.payload?.template?.name)
    );

    let sent = 0;
    let failed = 0;
    let held = 0;
    let skipped = 0;
    for (const row of rows) {
      const result = await retryDelivery(base44, row);
      if (result.status === 'sent') sent += 1;
      else if (result.status === 'failed') failed += 1;
      else if (result.status === 'held') held += 1;
      else skipped += 1;
    }

    return Response.json({
      success: true,
      recovered: recovery.requeued,
      held_from_stale_claims: recovery.held,
      examined: rows.length,
      sent,
      failed,
      held,
      skipped,
    });
  } catch (err) {
    return Response.json({ error: err.message }, { status: 500 });
  }
}