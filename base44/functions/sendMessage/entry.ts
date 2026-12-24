import { createClientFromRequest } from 'npm:@base44/sdk@0.8.52';
import { getActiveUser } from '../../shared/moderation.ts';
import { prepareNotification } from '../../shared/notificationLocalization.ts';
import { sendEventEmail } from '../../shared/email.ts';

const MESSAGE_TYPES = ['text', 'proposal', 'inspection_request', 'system', 'offer'];

// Sends a message between members. Blocks are enforced server-side in both
// directions, and the sender identity is always taken from the authenticated
// user, so a blocked member can't reach their target by calling the entity
// API directly.
export default async function(req) {
  try {
    const base44 = createClientFromRequest(req);
    const { user, status, error } = await getActiveUser(base44);
    if (!user) return Response.json({ error }, { status });

    const body = await req.json();
    const toUserId = String(body.to_user_id || '');
    const text = String(body.text || '').slice(0, 2000).trim();
    if (!toUserId) {
      return Response.json({ error: 'to_user_id is required' }, { status: 400 });
    }
    if (!text) {
      return Response.json({ error: 'Message text is required' }, { status: 400 });
    }
    if (toUserId === user.id) {
      return Response.json({ error: 'Forbidden' }, { status: 403 });
    }
    const messageType = MESSAGE_TYPES.includes(body.message_type) ? body.message_type : 'text';
    let proposalHours = null;
    if (messageType === 'proposal') {
      const n = Number(body.proposal_hours);
      if (Number.isFinite(n) && n >= 0 && n <= 10000) proposalHours = n;
    }

    const db = base44.asServiceRole.entities;

    // Messages are user-facing: store the name shortened (first name + last initial)
    const nameParts = String(user.full_name || '').trim().split(/\s+/);
    const shortName = nameParts.length > 1
      ? `${nameParts[0]} ${nameParts[nameParts.length - 1][0].toUpperCase()}.`
      : (nameParts[0] || '');

    // Enforce blocks in either direction
    const blocksA = await db.BlockedUser.filter({ blocker_id: user.id, blocked_id: toUserId });
    const blocksB = await db.BlockedUser.filter({ blocker_id: toUserId, blocked_id: user.id });
    if (blocksA[0] || blocksB[0]) {
      return Response.json({ error: "You can't exchange messages with this person." }, { status: 403 });
    }

    // When tied to a thread, the sender must be a participant of it
    const payload = {
      from_user_id: user.id,
      from_user_name: shortName,
      to_user_id: toUserId,
      text,
      message_type: messageType
    };
    if (proposalHours !== null) payload.proposal_hours = proposalHours;
    if (body.negotiation_id) {
      const negotiationId = String(body.negotiation_id);
      const negotiations = await db.Negotiation.filter({ id: negotiationId });
      const negotiation = negotiations[0];
      if (!negotiation || (user.id !== negotiation.offerer_id && user.id !== negotiation.bidder_id)) {
        return Response.json({ error: 'Forbidden' }, { status: 403 });
      }
      payload.negotiation_id = negotiationId;
    }
    if (body.agreement_id) {
      const agreementId = String(body.agreement_id);
      const agreements = await db.Agreement.filter({ id: agreementId });
      const agreement = agreements[0];
      if (!agreement || (user.id !== agreement.offerer_id && user.id !== agreement.worker_id)) {
        return Response.json({ error: 'Forbidden' }, { status: 403 });
      }
      payload.agreement_id = agreementId;
    }
    if (body.item_id) payload.item_id = String(body.item_id);

    const message = await db.Message.create(payload);

    // The recipient hears about the message here, not in the browser: the
    // sender, the recipient and the thread are all taken from the stored
    // records above. Both channels are best-effort — a delivery problem never
    // fails the message itself.
    const threadId = payload.negotiation_id || payload.agreement_id || null;
    const linkPath = payload.negotiation_id
      ? `/negotiation?id=${payload.negotiation_id}`
      : payload.agreement_id ? `/chat?agreementId=${payload.agreement_id}` : '/notifications';

    let threadTitle = '';
    try {
      if (payload.negotiation_id) {
        const rows = await db.Negotiation.filter({ id: payload.negotiation_id });
        threadTitle = rows[0]?.item_title || '';
      } else if (payload.agreement_id) {
        const rows = await db.Agreement.filter({ id: payload.agreement_id });
        threadTitle = rows[0]?.item_title || '';
      }
    } catch (e) { /* title is cosmetic */ }

    try {
      await db.Notification.create(await prepareNotification(db, {
        user_id: toUserId,
        type: 'new_message',
        title: 'New message',
        message: `${user.full_name} sent you a message about ${threadTitle}`,
        related_id: threadId,
        related_type: payload.negotiation_id ? 'negotiation' : payload.agreement_id ? 'agreement' : null,
        link_url: linkPath,
        from_user_id: user.id,
        from_user_name: user.full_name
      }, threadTitle
        ? { key: 'message_about', vars: { name: shortName, title: threadTitle } }
        : { key: 'new_message', vars: { name: shortName, text: '…' } }));
    } catch (e) { /* in-app notification is best-effort */ }

    // Aggregation: at most one message email per thread per 30 minutes. The
    // dedupe key carries the time bucket, so rapid replies add nothing, while a
    // new conversation after the window sends again. The email never contains
    // the message text.
    if (threadId) {
      const bucket = Math.floor(Date.now() / (30 * 60 * 1000));
      await sendEventEmail(base44, {
        eventType: 'message_new',
        userId: toUserId,
        dedupeKey: `message_new:${threadId}:${toUserId}:${bucket}`,
        linkPath,
        relatedId: threadId,
        relatedType: payload.negotiation_id ? 'negotiation' : 'agreement',
        vars: { name: shortName, title: threadTitle }
      });
    }

    return Response.json({ success: true, message });
  } catch (err) {
    return Response.json({ error: err.message }, { status: 500 });
  }
}