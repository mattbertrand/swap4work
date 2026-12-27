import { createClientFromRequest } from 'npm:@base44/sdk@0.8.52';
import { getActiveUser } from '../../shared/moderation.ts';
import { confirmAgreementTerms } from '../../shared/agreementConfirmation.ts';

// Confirms the caller's side of an agreement's terms, and locks the agreement
// (reserving the listing and converting the negotiation) once both participants
// have confirmed.
//
// The caller may only name a negotiation or an agreement. Who the caller is, which
// side of the agreement they are, which confirmation field is written and every
// side effect are derived from stored records — a supplied user id, role or field
// name is never read. Offer acceptance counts as the accepting party's
// confirmation (recorded by respondToNegotiation), so this function is the other
// participant's confirmation.
export default async function (req) {
  try {
    const base44 = createClientFromRequest(req);
    const { user, status, error } = await getActiveUser(base44);
    if (!user) return Response.json({ error }, { status });

    const body = await req.json().catch(() => ({}));
    const negotiationId = body.negotiation_id ? String(body.negotiation_id) : null;
    const agreementId = body.agreement_id ? String(body.agreement_id) : null;
    if (!negotiationId && !agreementId) {
      return Response.json({ error: 'negotiation_id or agreement_id is required' }, { status: 400 });
    }

    const result = await confirmAgreementTerms(base44.asServiceRole.entities, {
      userId: user.id,
      negotiationId,
      agreementId
    });

    if (!result.ok) return Response.json({ error: result.error }, { status: result.httpStatus });
    return Response.json(result);
  } catch (err) {
    return Response.json({ error: err.message }, { status: 500 });
  }
}