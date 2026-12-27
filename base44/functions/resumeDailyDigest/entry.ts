import { createClientFromRequest } from 'npm:@base44/sdk@0.8.54';
import { runDailyDigest } from '../../shared/digestRun.ts';

// Continues an unfinished daily digest run — the newest one, whichever Pacific
// day it belongs to. It runs at any hour so a run can never be stranded when the
// morning window closes, and it never creates a run (resumeOnly), so a late
// resume can never start a second daily digest or mail a member twice: the
// per-member day lock and the run's own checkpoints still decide what is sent.
export default async function (req) {
  try {
    const base44 = createClientFromRequest(req);
    const caller = await base44.auth.me().catch((e) => (e.status === 401 ? null : Promise.reject(e)));
    if (!caller) return Response.json({ error: 'Unauthorized' }, { status: 401 });
    if (caller.role !== 'admin') return Response.json({ error: 'Forbidden' }, { status: 403 });

    const result = await runDailyDigest(base44, { resumeOnly: true });
    return Response.json({ success: true, resumed: !result?.skipped, result });
  } catch (err) {
    return Response.json({ error: err.message }, { status: 500 });
  }
}