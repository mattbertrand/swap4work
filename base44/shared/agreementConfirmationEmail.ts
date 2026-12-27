// The one email for the agreement's first confirmation.
//
// An accepted offer is the accepting participant's terms confirmation (see
// respondToNegotiation), and confirmAgreementTerms records the other
// participant's. Whichever of the two confirms first, the OTHER participant is
// the one who still has to confirm — that member gets exactly one email asking
// them to review and confirm.
//
// Every input is derived from stored records: the agreement's own participant
// ids, the server-only confirmation ledger, and the recipient's stored language.
// A caller-supplied user id, address, role or recipient is never read.
//
// One logical event per agreement and waiting member:
//   agreement_confirmation:<agreementId>:<waitingUserId>
// Both confirmation paths resolve to that same key, so a retry, a repeat, or a
// confirmation made from the other page can never produce a second email. The
// ledger's claim token owns the send (base44/shared/email.ts), an ambiguous
// provider outcome is held and never resent automatically, and a definite
// failure is retried by the scheduled sweep from the row's stored copy.
//
// Email is best-effort: it is called only after the confirmation has already
// persisted, and a failure here is returned, never thrown, so it can never undo
// a confirmation, block a lock, or fail an offer acceptance.

import { sendEventEmail } from './email.ts';
import { legacyPublicName } from './displayName.ts';
import { CONFIRMABLE_STATUS, isSelfDealt } from './agreementConfirmation.ts';

export const AGREEMENT_CONFIRMATION_EVENT = 'agreement_confirmation';

export function agreementConfirmationKey(agreementId: string, waitingUserId: string) {
  return `${AGREEMENT_CONFIRMATION_EVENT}:${agreementId}:${waitingUserId}`;
}

export function agreementConfirmationLink(agreementId: string) {
  return `/agreementdetail?id=${agreementId}`;
}

function first(rows: any) {
  return (rows || [])[0] || null;
}

// The member who already confirmed, named the way the rest of the app names a
// member in an email (first name plus initial), from the stored agreement.
function confirmerName(agreement: any, confirmerId: string) {
  const raw = confirmerId === agreement.offerer_id
    ? agreement.offerer_name
    : agreement.worker_name;
  return legacyPublicName(raw) || 'A member';
}

/**
 * Sends the waiting-for-confirmation email when exactly one participant has
 * confirmed a still-proposed agreement, and the other has not.
 *
 * Returns { sent, reason }. Never throws.
 */
export async function notifyAgreementWaitingConfirmation(base44: any, opts: {
  agreementId: string;
  actorId: string;
}) {
  try {
    const { agreementId, actorId } = opts;
    if (!agreementId || !actorId) return { sent: false, reason: 'invalid_event' };

    const db = base44.asServiceRole.entities;
    const agreement = first(await db.Agreement.filter({ id: agreementId }));
    if (!agreement) return { sent: false, reason: 'no_agreement' };
    if (isSelfDealt(agreement)) return { sent: false, reason: 'invalid_agreement' };
    // Locked, in progress, cancelled or disputed: nothing is waiting.
    if (agreement.status !== CONFIRMABLE_STATUS || agreement.is_locked === true) {
      return { sent: false, reason: 'not_waiting' };
    }
    // Only a participant can drive this event.
    if (actorId !== agreement.offerer_id && actorId !== agreement.worker_id) {
      return { sent: false, reason: 'forbidden' };
    }

    const rows = await db.AgreementTermsConfirmation.filter({ agreement_id: agreementId });
    const confirmed = new Set((rows || []).map((row: any) => row.user_id));
    const offererConfirmed = confirmed.has(agreement.offerer_id);
    const workerConfirmed = confirmed.has(agreement.worker_id);
    // Both (locked) or neither (nobody has confirmed yet): no waiting member.
    if (offererConfirmed === workerConfirmed) {
      return { sent: false, reason: offererConfirmed ? 'already_confirmed' : 'no_confirmation' };
    }

    const confirmerId = offererConfirmed ? agreement.offerer_id : agreement.worker_id;
    const waitingUserId = offererConfirmed ? agreement.worker_id : agreement.offerer_id;
    // The member who just confirmed never receives the waiting email.
    if (waitingUserId === actorId) return { sent: false, reason: 'actor_is_recipient' };

    const result = await sendEventEmail(base44, {
      eventType: AGREEMENT_CONFIRMATION_EVENT,
      userId: waitingUserId,
      dedupeKey: agreementConfirmationKey(agreementId, waitingUserId),
      linkPath: agreementConfirmationLink(agreementId),
      relatedId: agreementId,
      relatedType: 'agreement',
      vars: {
        title: agreement.item_title,
        name: confirmerName(agreement, confirmerId)
      }
    });

    return { sent: result.status === 'sent', reason: result.reason || result.status };
  } catch (err) {
    return { sent: false, reason: 'exception' };
  }
}