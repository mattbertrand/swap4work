import { createClientFromRequest } from 'npm:@base44/sdk@0.8.52';
import { getActiveUser } from '../../shared/moderation.ts';
import { openAgreementDispute } from '../../shared/disputeOpening.ts';

// Opens a dispute for an agreement. The caller may only name the agreement and
// supply the dispute's own fields: who opened it, whether they are a
// participant, whether the agreement may be disputed and the resulting status
// are derived from stored records by the shared transition.
//
// This replaces the previous client-side Dispute.create + Agreement.status
// write. Dispute records are now server-only (admin RLS), so this is the only
// path that can open one.
//
// No notification or email is generated here, which preserves the previous
// behaviour exactly: opening a dispute never notified the other participant.
export default async function (req) {
  try {
    const base44 = createClientFromRequest(req);
    const { user, status, error } = await getActiveUser(base44);
    if (!user) return Response.json({ error }, { status });

    const body = await req.json().catch(() => ({}));

    const result = await openAgreementDispute(base44.asServiceRole.entities, {
      userId: user.id,
      agreementId: body.agreement_id,
      reason: body.reason,
      description: body.description
    });

    if (!result.ok) return Response.json({ error: result.error }, { status: result.httpStatus });
    return Response.json(result);
  } catch (err) {
    return Response.json({ error: err.message }, { status: 500 });
  }
}