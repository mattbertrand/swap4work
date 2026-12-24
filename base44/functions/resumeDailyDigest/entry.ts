import { createClientFromRequest } from 'npm:@base44/sdk@0.8.54';
import { runDailyDigest, pacificDay, pacificHour } from '../../shared/digestRun.ts';

// Continues a daily digest run that stopped partway through (a request cut off,
// or a batch that ran long). It only ever resumes TODAY's run, only while that
// run's lease has lapsed, and only during the same Pacific morning window as the
// scheduled digest — so a stale run is never mailed out late in the day.
const LATEST_HOUR = 18;
const EARLIEST_HOUR = 8;

export default async function (req) {
  try {
    const base44 = createClientFromRequest(req);
    const caller = await base44.auth.me().catch((e) => (e.status === 401 ? null : Promise.reject(e)));
    if (!caller) return Response.json({ error: 'Unauthorized' }, { status: 401 });
    if (caller.role !== 'admin') return Response.json({ error: 'Forbidden' }, { status: 403 });

    const hour = pacificHour();
    if (hour >= LATEST_HOUR || hour < EARLIEST_HOUR) {
      return Response.json({ success: true, skipped: 'outside_window' });
    }

    const db = base44.asServiceRole.entities;
    const day = pacificDay();
    const run = (await db.DigestRun.filter({ day }))[0];
    if (!run || run.status === 'completed') {
      return Response.json({ success: true, skipped: 'nothing_to_resume' });
    }
    // A live lease means another invocation is already working on it.
    if (run.lease_expires_at && run.lease_expires_at > new Date().toISOString()) {
      return Response.json({ success: true, skipped: 'run_in_progress' });
    }

    const result = await runDailyDigest(base44, {});
    return Response.json({ success: true, resumed: true, result });
  } catch (err) {
    return Response.json({ error: err.message }, { status: 500 });
  }
}