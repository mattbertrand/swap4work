import { createClientFromRequest } from 'npm:@base44/sdk@0.8.52';
import { getActiveUser, loadVerifiedAgreement } from '../../shared/moderation.ts';
import { prepareNotification } from '../../shared/notificationLocalization.ts';
import { legacyPublicName } from '../../shared/displayName.ts';
import { sendEventEmail } from '../../shared/email.ts';

// The worker marks the agreed work as finished. The status change and the
// offerer's notification + email happen here, from the stored agreement, so the
// message text and recipient are never built by the browser.
export default async function (req) {
  try {
    const base44 = createClientFromRequest(req);
    const { user, status, error } = await getActiveUser(base44);
    if (!user) return Response.json({ error }, { status });

    const body = await req.json().catch(() => ({}));
    const agreementId = String(body.agreement_id || '');
    if (!agreementId) return Response.json({ error: 'agreement_id is required' }, { status: 400 });

    const db = base44.asServiceRole.entities;
    const { agreement, status: loadStatus, error: loadError } = await loadVerifiedAgreement(db, agreementId);
    if (!agreement) return Response.json({ error: loadError }, { status: loadStatus });

    if (user.id !== agreement.worker_id) {
      return Response.json({ error: 'Only the member doing the work can mark it complete' }, { status: 403 });
    }
    if (agreement.status !== 'locked' && agreement.status !== 'in_progress') {
      return Response.json({ error: 'This agreement is not in progress' }, { status: 400 });
    }

    await db.Agreement.update(agreementId, { status: 'ready_for_handover' });

    const senderName = legacyPublicName(user.display_name || user.full_name) || 'A member';
    try {
      await db.Notification.create(await prepareNotification(db, {
        user_id: agreement.offerer_id,
        type: 'work_completed',
        title: 'Work completed!',
        message: `${user.full_name} has completed the work for ${agreement.item_title}. Please review and confirm handover.`,
        related_id: agreementId,
        related_type: 'agreement',
        link_url: `/agreementdetail?id=${agreementId}`,
        from_user_id: user.id,
        from_user_name: user.full_name
      }, { key: 'work_review', vars: { name: senderName, title: agreement.item_title } }));
    } catch (e) { /* in-app notification is best-effort */ }

    await sendEventEmail(base44, {
      eventType: 'work_completed',
      userId: agreement.offerer_id,
      dedupeKey: `work_completed:${agreementId}`,
      linkPath: `/agreementdetail?id=${agreementId}`,
      relatedId: agreementId,
      relatedType: 'agreement',
      vars: { name: senderName, title: agreement.item_title }
    });

    return Response.json({ success: true, status: 'ready_for_handover' });
  } catch (err) {
    return Response.json({ error: err.message }, { status: 500 });
  }
}