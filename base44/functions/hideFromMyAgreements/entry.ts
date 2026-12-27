import { createClientFromRequest } from 'npm:@base44/sdk@0.8.52';
import { getActiveUser } from '../../shared/moderation.ts';
import { hideAgreementFromList } from '../../shared/agreementLifecycle.ts';

// Removes one finished agreement from the caller's own list.
//
// Nothing is deleted: the agreement and its history stay in place for the other
// participant. Only finished agreements can be removed — a live exchange has to
// be cancelled or completed through its own process first, so it can never
// disappear from a list while it is still in progress.
export default async function (req) {
  try {
    const base44 = createClientFromRequest(req);
    const { user, status, error } = await getActiveUser(base44);
    if (!user) return Response.json({ error }, { status });

    const body = await req.json().catch(() => ({}));
    const agreementId = String(body.agreement_id || '');
    if (!agreementId) return Response.json({ error: 'agreement_id is required' }, { status: 400 });

    const db = base44.asServiceRole.entities;
    const outcome = await hideAgreementFromList(db, user, agreementId);
    if (outcome.error) return Response.json({ error: outcome.error }, { status: outcome.status });

    return Response.json(outcome.result);
  } catch (err) {
    return Response.json({ error: err.message }, { status: 500 });
  }
}