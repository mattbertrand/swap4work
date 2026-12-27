// Authoritative lifecycle operations for agreements and negotiations.
//
// Two things the browser used to do directly are handled here instead:
//
// 1. Withdrawing an agreement that was created when an offer was accepted but
//    has not started yet. The negotiation page used to write `status: 'cancelled'`
//    on whichever agreement it found by item id, then mark the negotiation
//    declined. That is a pre-lock withdrawal, not a mutual cancellation: no work
//    has been logged, so no CancellationRequest is needed and no cancellation
//    email is sent. Only the participant named on both stored records can do it.
//
// 2. Removing a finished exchange from one member's own list. The MyAgreements
//    page used to delete the shared Agreement row, which destroyed the other
//    participant's history. Hiding is per member and never deletes anything.

import { prepareNotification } from './notificationLocalization.ts';
import { legacyPublicName } from './displayName.ts';

type Row = Record<string, any>;

function first(rows: Row[] | undefined | null): Row | null {
  return (rows || [])[0] || null;
}

// Agreement statuses that mean work is under way. These follow the cancellation
// request/approval flow, never a silent withdrawal.
const STARTED_STATUSES = ['locked', 'in_progress', 'ready_for_handover'];

// What a member may remove from their own list, per record type. Anything live
// stays visible until it is finished through its own lifecycle.
const HIDE_RULES: Record<string, {
  collection: string;
  allowed: string[];
  participants: (row: Row) => string[];
  blocked: string;
}> = {
  agreement: {
    collection: 'Agreement',
    allowed: ['completed', 'cancelled', 'cancelled_mutual'],
    participants: (row) => [row.offerer_id, row.worker_id],
    blocked: 'This agreement is still active. Open it to cancel or finish it through the proper process.'
  },
  negotiation: {
    collection: 'Negotiation',
    allowed: ['declined', 'expired', 'closed'],
    participants: (row) => [row.offerer_id, row.bidder_id],
    blocked: 'This negotiation is still active and cannot be removed from your list.'
  }
};

// Reads the listing's current reservation without changing it, so a caller can
// refuse before it writes anything.
export async function inspectItemReservation(db, agreement: Row) {
  const item = first(await db.Item.filter({ id: agreement.item_id }));
  if (!item || item.is_reserved !== true) return { reserved: false, conflict: false };
  const reservedFor = item.reserved_for_agreement_id || null;
  return { reserved: true, conflict: !!reservedFor && reservedFor !== agreement.id };
}

// Releases a listing's reservation, but only when that reservation belongs to
// this exact agreement. A reservation held by another agreement is never
// overwritten; the caller decides whether that is a conflict (cancellation) or
// simply not its business (withdrawal).
export async function releaseItemReservation(db, agreement: Row, { failOnForeign = false } = {}) {
  const item = first(await db.Item.filter({ id: agreement.item_id }));
  if (!item || item.is_reserved !== true) return { released: false, conflict: false };

  const reservedFor = item.reserved_for_agreement_id || null;
  if (reservedFor !== agreement.id) {
    // Reserved for a different agreement (or for an unknown owner): leave it alone.
    return { released: false, conflict: failOnForeign && !!reservedFor };
  }

  const res = await db.Item.updateMany(
    { id: item.id, reserved_for_agreement_id: agreement.id },
    { $set: { is_reserved: false, reserved_for_agreement_id: null, status: 'active' } }
  );
  return { released: res.updated === 1, conflict: false };
}

// Withdraws an agreement that is still waiting on terms confirmation.
export async function withdrawAgreementProposal(
  db,
  user: Row,
  { negotiationId, agreementId }: { negotiationId: string; agreementId: string }
) {
  const negotiation = first(await db.Negotiation.filter({ id: negotiationId }));
  if (!negotiation) return { status: 404, error: 'Negotiation not found' };

  if (user.id !== negotiation.offerer_id && user.id !== negotiation.bidder_id) {
    return { status: 403, error: 'Forbidden' };
  }

  const agreement = first(await db.Agreement.filter({ id: agreementId }));
  if (!agreement) return { status: 404, error: 'Agreement not found' };
  if (agreement.offerer_id === agreement.worker_id) {
    return { status: 400, error: 'Invalid agreement' };
  }
  if (user.id !== agreement.offerer_id && user.id !== agreement.worker_id) {
    return { status: 403, error: 'Forbidden' };
  }

  // The client names both records, so they must describe the same exchange:
  // same listing and the same two people. A client cannot pair its own
  // negotiation with somebody else's agreement.
  if (
    agreement.item_id !== negotiation.item_id ||
    agreement.offerer_id !== negotiation.offerer_id ||
    agreement.worker_id !== negotiation.bidder_id
  ) {
    return { status: 409, error: 'These records do not belong to the same exchange' };
  }

  if (STARTED_STATUSES.includes(agreement.status)) {
    return { status: 409, error: 'This agreement has already started. Use the cancellation request instead.' };
  }
  if (agreement.status === 'completed') {
    return { status: 409, error: 'This agreement is already complete.' };
  }
  if (agreement.status === 'disputed') {
    return { status: 409, error: 'This agreement is under dispute and cannot be cancelled here.' };
  }

  // A cancellation request that is waiting for an answer must be answered, not
  // stepped around by a second, silent cancellation path.
  let pending = null;
  try {
    pending = first(await db.CancellationRequest.filter({ agreement_id: agreement.id, status: 'pending' }));
  } catch (e) {
    pending = null;
  }
  if (pending) {
    return { status: 409, error: 'A cancellation request is pending for this agreement. Answer it first.' };
  }

  const alreadyCancelled = agreement.status === 'cancelled';
  if (!alreadyCancelled && agreement.status !== 'proposed') {
    return { status: 409, error: 'This agreement can no longer be withdrawn.' };
  }
  if (!alreadyCancelled && negotiation.status !== 'accepted') {
    return { status: 409, error: 'This negotiation is no longer waiting on an agreement.' };
  }

  let transitioned = false;

  if (!alreadyCancelled) {
    const now = new Date().toISOString();
    const claim = await db.Agreement.updateMany(
      { id: agreement.id, status: 'proposed' },
      {
        $set: {
          status: 'cancelled',
          history: [
            ...(agreement.history || []),
            {
              timestamp: now,
              actor_id: user.id,
              actor_name: user.full_name,
              action: 'agreement_withdrawn',
              message: 'Agreement withdrawn before work started'
            }
          ]
        }
      }
    );
    if (claim.updated !== 1) {
      // Someone confirmed the terms (locking the agreement) or another request
      // cancelled it between our read and our write.
      const current = first(await db.Agreement.filter({ id: agreement.id }));
      if (!current || current.status !== 'cancelled') {
        return { status: 409, error: 'This agreement has already started. Use the cancellation request instead.' };
      }
      transitioned = true;
    } else {
      transitioned = true;
    }
  }

  if (negotiation.status === 'accepted') {
    const closed = await db.Negotiation.updateMany(
      { id: negotiationId, status: 'accepted' },
      { $set: { status: 'declined' } }
    );
    if (closed.updated !== 1) {
      const current = first(await db.Negotiation.filter({ id: negotiationId }));
      if (!current || current.status !== 'declined') {
        // The agreement is already withdrawn; a retry finishes this step.
        return {
          status: 409,
          error: 'This negotiation changed while the agreement was being withdrawn. Reload and try again.'
        };
      }
      transitioned = true;
    } else {
      transitioned = true;
    }
  }

  // Only ever releases a reservation this agreement actually holds. At this
  // stage the listing is normally unreserved, so this is a safety net.
  let itemReleased = false;
  try {
    const release = await releaseItemReservation(db, agreement);
    itemReleased = release.released;
  } catch (e) {
    itemReleased = false;
  }

  // The old page sent this notification and system message from the browser.
  // They are produced here instead, from stored records, and only for the call
  // that actually changed the records — a retry never sends a second copy.
  if (transitioned) {
    const otherUserId = user.id === agreement.offerer_id ? agreement.worker_id : agreement.offerer_id;
    const senderName = legacyPublicName(user.display_name || user.full_name) || 'A member';
    let otherLang = 'en';
    try {
      const others = await db.User.filter({ id: otherUserId });
      if (others[0]?.language === 'es') otherLang = 'es';
    } catch (e) { /* language lookup is best-effort */ }

    try {
      await db.Notification.create(await prepareNotification(db, {
        user_id: otherUserId,
        type: 'offer_declined',
        title: 'Agreement cancelled',
        message: `${senderName} cancelled the agreement for ${agreement.item_title}`,
        related_id: negotiationId,
        related_type: 'negotiation',
        link_url: '/browse',
        from_user_id: user.id,
        from_user_name: user.full_name
      }, { key: 'agreement_cancelled', vars: { name: senderName, title: agreement.item_title } }));
    } catch (e) { /* in-app notification is best-effort */ }

    try {
      await db.Message.create({
        negotiation_id: negotiationId,
        from_user_id: user.id,
        from_user_name: senderName,
        to_user_id: otherUserId,
        text: otherLang === 'es'
          ? `❌ ${senderName} canceló el acuerdo.`
          : `❌ ${senderName} cancelled the agreement.`,
        message_type: 'system'
      });
    } catch (e) { /* system message is best-effort */ }
  }

  return {
    result: {
      success: true,
      status: 'cancelled',
      agreement_id: agreement.id,
      negotiation_status: 'declined',
      item_released: itemReleased,
      already_withdrawn: !transitioned
    }
  };
}

// Hides one finished record from the caller's own list. The record itself is
// untouched, so the other participant still sees it and no history is lost.
export async function hideLifecycleRecord(db, user: Row, { type, id }: { type: string; id: string }) {
  const rule = HIDE_RULES[String(type || '')];
  if (!rule) return { status: 400, error: 'type must be agreement or negotiation' };

  const collection = db[rule.collection];
  const record = first(await collection.filter({ id }));
  if (!record) return { status: 404, error: 'Not found' };
  if (!rule.participants(record).includes(user.id)) {
    return { status: 403, error: 'Forbidden' };
  }
  if (!rule.allowed.includes(record.status)) {
    return { status: 409, error: rule.blocked };
  }

  // $addToSet keeps the other participant's own hidden flag intact when both
  // members hide the same record at the same time.
  const res = await collection.updateMany({ id }, { $addToSet: { hidden_for: user.id } });
  if (res.updated !== 1) return { status: 409, error: 'This record could not be updated. Reload and try again.' };

  return { result: { success: true, type, id, hidden: true } };
}