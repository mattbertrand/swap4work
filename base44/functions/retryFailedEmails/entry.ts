import { createClientFromRequest } from 'npm:@base44/sdk@0.8.54';
import { retryDelivery, MAX_ATTEMPTS } from '../../shared/email.ts';

// Bounded retry sweep for failed transactional emails.
//
// Runs from the scheduled retry workflow. Only rows that are still failed,
// below the attempt cap and older than the quiet period are retried; the row's
// dedupe_key still owns the delivery, so a retry can never add a second email
// for the same event. Digests are not retried: they are daily and idempotent,
// and re-sending one late would duplicate the next day's.
const QUIET_PERIOD_MS = 10 * 60 * 1000;
const BATCH = 25;

export default async function (req) {
  try {
    const base44 = createClientFromRequest(req);
    const caller = await base44.auth.me().catch((e) => (e.status === 401 ? null : Promise.reject(e)));
    if (!caller) return Response.json({ error: 'Unauthorized' }, { status: 401 });
    if (caller.role !== 'admin') return Response.json({ error: 'Forbidden' }, { status: 403 });

    const db = base44.asServiceRole.entities;
    const cutoff = new Date(Date.now() - QUIET_PERIOD_MS).toISOString();
    const page = await db.EmailDelivery.filter({ status: 'failed' }, { sort: 'last_attempt_at', limit: BATCH });
    const rows = (page.items || []).filter((row) =>
      row.event_type !== 'digest' &&
      (row.attempts || 0) < MAX_ATTEMPTS &&
      (!row.last_attempt_at || row.last_attempt_at <= cutoff) &&
      row?.payload?.copy
    );

    let sent = 0;
    let failed = 0;
    for (const row of rows) {
      const result = await retryDelivery(base44, row);
      if (result.status === 'sent') sent += 1;
      else if (result.status === 'failed') failed += 1;
    }

    return Response.json({ success: true, examined: rows.length, sent, failed });
  } catch (err) {
    return Response.json({ error: err.message }, { status: 500 });
  }
}