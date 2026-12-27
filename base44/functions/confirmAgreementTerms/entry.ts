import { createClientFromRequest } from 'npm:@base44/sdk@0.8.52';
import { getActiveUser } from '../../shared/moderation.ts';
import { confirmAgreementTerms } from '../../shared/agreementConfirmation.ts';
import { notifyAgreementWaitingConfirmation } from '../../shared/agreementConfirmationEmail.ts';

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

    // The caller's confirmation persisted and the agreement is still waiting, so
    // the other participant is the one who has to confirm now: tell them once.
    // Best-effort, after the transition — it can never undo the confirmation,
    // and the ledger keeps a repeat or a retry from becoming a second email.
    // When both confirmed the agreement locked above and nothing is sent.
    if (result.both_confirmed === false) {
      await notifyAgreementWaitingConfirmation(base44, {
        agreementId: result.agreement_id,
        actorId: user.id
      });
    }

    return Response.json(result);
  } catch (err) {
    return Response.json({ error: err.message }, { status: 500 });
  }
}