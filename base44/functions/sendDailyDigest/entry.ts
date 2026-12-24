import { createClientFromRequest } from 'npm:@base44/sdk@0.8.54';
import { runDailyDigest } from '../../shared/digestRun.ts';

// Daily marketplace digest. Admin-only: it is called by the digest workflow and
// by an administrator previewing the result. All the batching, checkpointing and
// sending logic lives in shared/digestRun.ts, so the continuation workflow runs
// exactly the same code.
export default async function (req) {
  try {
    const base44 = createClientFromRequest(req);
    const caller = await base44.auth.me().catch((e) => (e.status === 401 ? null : Promise.reject(e)));
    if (!caller) return Response.json({ error: 'Unauthorized' }, { status: 401 });
    if (caller.role !== 'admin') return Response.json({ error: 'Forbidden' }, { status: 403 });

    const body = await req.json().catch(() => ({}));
    const result = await runDailyDigest(base44, {
      dryRun: body.dry_run === true,
      windowDays: body.window_days,
    });
    return Response.json(result);
  } catch (err) {
    return Response.json({ error: err.message }, { status: 500 });
  }
}