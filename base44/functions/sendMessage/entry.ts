import { createClientFromRequest } from 'npm:@base44/sdk@0.8.52';
import { getActiveUser } from '../../shared/moderation.ts';
import { prepareNotification } from '../../shared/notificationLocalization.ts';
import { sendEventEmail } from '../../shared/email.ts';
import { resolveMessageRecipient } from '../../shared/messageRecipients.ts';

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
    // The recipient is derived from the stored thread below; this value is only
    // an assertion the caller makes about it.
    const assertedRecipientId = body.to_user_id ? String(body.to_user_id) : '';
    const text = String(body.text || '').slice(0, 2000).trim();
    if (!text) {
      return Response.json({ error: 'Message text is required' }, { status: 400 });
    }
    const messageType = MESSAGE_TYPES.includes(body.message_type) ? body.message_type : 'text';
    let proposalHours = null;
    if (messageType === 'proposal') {
      const n = Number(body.proposal_hours);
      if (Number.isFinite(n) && n >= 0 && n <= 10000) proposalHours = n;
    }

    const db = base44.asServiceRole.entities;

    // The stored negotiation/agreement is the only authority for the recipient.
    // Everything below — message, notification, email and its dedupe key — uses
    // the single recipient derived here, and a caller-supplied recipient that
    // disagrees is rejected before anything is written.
    const negotiationId = body.negotiation_id ? String(body.negotiation_id) : '';
    const agreementId = body.agreement_id ? String(body.agreement_id) : '';
    if (!negotiationId && !agreementId) {
      return Response.json({ error: 'A message must belong to a negotiation or an agreement.' }, { status: 400 });
    }
    if (negotiationId && agreementId) {
      return Response.json({ error: 'A message cannot belong to both a negotiation and an agreement.' }, { status: 400 });
    }

    const threadRows = negotiationId
      ? await db.Negotiation.filter({ id: negotiationId })
      : await db.Agreement.filter({ id: agreementId });
    const thread = threadRows[0];
    if (!thread) {
      return Response.json({ error: 'Conversation not found' }, { status: 404 });
    }

    const resolution = resolveMessageRecipient({
      kind: negotiationId ? 'negotiation' : 'agreement',
      record: thread,
      senderId: user.id,
      assertedRecipientId
    });
    if (!resolution.ok) {
      return Response.json({ error: resolution.error }, { status: resolution.status });
    }
    const recipientId = resolution.recipientId;

    // Messages are user-facing: store the name shortened (first name + last initial)
    const nameParts = String(user.full_name || '').trim().split(/\s+/);
    const shortName = nameParts.length > 1
      ? `${nameParts[0]} ${nameParts[nameParts.length - 1][0].toUpperCase()}.`
      : (nameParts[0] || '');

    // Enforce blocks in either direction
    const blocksA = await db.BlockedUser.filter({ blocker_id: user.id, blocked_id: recipientId });
    const blocksB = await db.BlockedUser.filter({ blocker_id: recipientId, blocked_id: user.id });
    if (blocksA[0] || blocksB[0]) {
      return Response.json({ error: "You can't exchange messages with this person." }, { status: 403 });
    }

    const payload = {
      from_user_id: user.id,
      from_user_name: shortName,
      to_user_id: recipientId,
      text,
      message_type: messageType
    };
    if (proposalHours !== null) payload.proposal_hours = proposalHours;
    if (negotiationId) payload.negotiation_id = negotiationId;
    if (agreementId) payload.agreement_id = agreementId;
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
        user_id: recipientId,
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
        userId: recipientId,
        dedupeKey: `message_new:${threadId}:${recipientId}:${bucket}`,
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