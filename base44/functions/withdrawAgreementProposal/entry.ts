import { createClientFromRequest } from 'npm:@base44/sdk@0.8.52';
import { getActiveUser } from '../../shared/moderation.ts';
import { withdrawAgreementProposal } from '../../shared/agreementLifecycle.ts';

// Withdraws an agreement that is still waiting on terms confirmation.
//
// The caller names a negotiation and the agreement it displayed; the parties,
// the listing and the current state are read from the stored records, and the
// caller must be the same person on both. This replaces the negotiation page's
// old direct write of `status: 'cancelled'` on a client-selected agreement.
export default async function (req) {
  try {
    const base44 = createClientFromRequest(req);
    const { user, status, error } = await getActiveUser(base44);
    if (!user) return Response.json({ error }, { status });

    const body = await req.json().catch(() => ({}));
    const negotiationId = String(body.negotiation_id || '');
    const agreementId = String(body.agreement_id || '');
    if (!negotiationId || !agreementId) {
      return Response.json({ error: 'negotiation_id and agreement_id are required' }, { status: 400 });
    }

    const db = base44.asServiceRole.entities;
    const outcome = await withdrawAgreementProposal(db, user, { negotiationId, agreementId });
    if (outcome.error) return Response.json({ error: outcome.error }, { status: outcome.status });

    return Response.json(outcome.result);
  } catch (err) {
    return Response.json({ error: err.message }, { status: 500 });
  }
}