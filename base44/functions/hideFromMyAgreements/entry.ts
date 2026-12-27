import { createClientFromRequest } from 'npm:@base44/sdk@0.8.52';
import { getActiveUser } from '../../shared/moderation.ts';
import { hideLifecycleRecord } from '../../shared/agreementLifecycle.ts';

// Removes one finished agreement or negotiation from the caller's own list.
//
// Nothing is deleted: the record and its history stay in place for the other
// participant. Only live records are refused, because those have to be finished
// through their own lifecycle instead of disappearing from a list.
export default async function (req) {
  try {
    const base44 = createClientFromRequest(req);
    const { user, status, error } = await getActiveUser(base44);
    if (!user) return Response.json({ error }, { status });

    const body = await req.json().catch(() => ({}));
    const type = String(body.type || '');
    const id = String(body.id || '');
    if (!id) return Response.json({ error: 'id is required' }, { status: 400 });

    const db = base44.asServiceRole.entities;
    const outcome = await hideLifecycleRecord(db, user, { type, id });
    if (outcome.error) return Response.json({ error: outcome.error }, { status: outcome.status });

    return Response.json(outcome.result);
  } catch (err) {
    return Response.json({ error: err.message }, { status: 500 });
  }
}