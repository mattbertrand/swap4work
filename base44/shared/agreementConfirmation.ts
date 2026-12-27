// Authoritative agreement terms-confirmation transition.
//
// Accepting an offer IS the accepting participant's terms confirmation: the
// backend records it in the server-only AgreementTermsConfirmation ledger (see
// respondToNegotiation). The offerer_agreed / worker_agreed fields on the
// Agreement are display mirrors only — every decision here is taken from the
// ledger and from the stored Agreement/Negotiation/Item, never from anything the
// browser sends besides the record ids.
//
// Why a ledger: Base44 entity rules are record-level, so they cannot restrict a
// participant to only their own confirmation field. A participant who may update
// their agreement could set the other side's flag directly. The ledger is only
// writable by backend functions (admin-only rules), so a forged mirror flag can
// never satisfy the lock condition.
//
// Concurrency: the lock is a single conditional write (updateMany matching
// status 'proposed' with both mirrors true). Only the request whose update
// matches a row runs the Item/Negotiation side effects, so they happen once per
// agreement. There is no multi-entity transaction on this platform: the item
// reservation and negotiation conversion are separate conditional writes, and a
// failure between them is reported honestly and repaired by a later call.

export const CONFIRMABLE_STATUS = 'proposed';
// Past the lock but still live: side effects may need repairing.
export const REPAIRABLE_STATUSES = ['locked', 'in_progress'];
// Past the lock and already advanced: nothing left to do.
export const SETTLED_STATUSES = ['ready_for_handover', 'completed'];
export const INELIGIBLE_STATUSES = ['cancelled', 'cancelled_mutual', 'disputed'];
const NEGOTIATION_READY_STATUSES = ['accepted', 'converted'];

export function roleFor(agreement: any, userId: string) {
  if (!agreement || !userId) return null;
  if (agreement.offerer_id === userId) return 'offerer';
  if (agreement.worker_id === userId) return 'worker';
  return null;
}

export function confirmationField(role: string) {
  if (role === 'offerer') return 'offerer_agreed';
  if (role === 'worker') return 'worker_agreed';
  return null;
}

// A self-dealt agreement (same member on both sides) can never be confirmed.
export function isSelfDealt(agreement: any) {
  return !!agreement && !!agreement.offerer_id && agreement.offerer_id === agreement.worker_id;
}

// Both sides confirmed, judged from the server-only ledger.
export function bothConfirmed(agreement: any, confirmedUserIds: string[]) {
  if (!agreement) return false;
  const ids = new Set(confirmedUserIds || []);
  return ids.has(agreement.offerer_id) && ids.has(agreement.worker_id);
}

function fail(httpStatus: number, error: string) {
  return { ok: false, httpStatus, error };
}

function first(rows: any) {
  return (rows || [])[0] || null;
}

// Deterministic owner of an exchange: earliest row wins, ties broken by id, so
// every request that sees the same rows elects the same agreement.
function byCreated(a: any, b: any) {
  const x = String(a?.created_date || '');
  const y = String(b?.created_date || '');
  if (x !== y) return x < y ? -1 : 1;
  return String(a?.id || '') < String(b?.id || '') ? -1 : 1;
}

const LIVE_AGREEMENT_STATUSES = [CONFIRMABLE_STATUS, ...REPAIRABLE_STATUSES, ...SETTLED_STATUSES];

// Reserves the listing and converts the negotiation, each only when it is not
// already in its final state, so a repeated call writes nothing and a previously
// failed side effect is repaired. Returns what actually holds afterwards.
async function applyLockSideEffects(db: any, opts: {
  agreement: any;
  itemId: string;
  negotiationId: string | null;
  actorId: string;
  notifyWaitlist: boolean;
}) {
  const { agreement, itemId, negotiationId, actorId, notifyWaitlist } = opts;
  const out = { item_reserved: false, negotiation_converted: true };

  try {
    const item = first(await db.Item.filter({ id: itemId }));
    const alreadyReserved = !!item
      && item.is_reserved === true
      && item.reserved_for_agreement_id === agreement.id
      && item.status === 'locked';
    if (alreadyReserved) {
      out.item_reserved = true;
    } else {
      const res = await db.Item.updateMany(
        { id: itemId },
        { $set: { is_reserved: true, reserved_for_agreement_id: agreement.id, status: 'locked' } }
      );
      out.item_reserved = res.updated === 1;
    }
  } catch (e) {
    out.item_reserved = false;
  }

  if (negotiationId) {
    try {
      const negotiation = first(await db.Negotiation.filter({ id: negotiationId }));
      if (negotiation && negotiation.status === 'converted') {
        out.negotiation_converted = true;
      } else {
        const res = await db.Negotiation.updateMany(
          { id: negotiationId, status: { $ne: 'converted' } },
          { $set: { status: 'converted' } }
        );
        out.negotiation_converted = res.updated === 1;
      }
    } catch (e) {
      out.negotiation_converted = false;
    }
  }

  // Waitlist members hear once, on the request that actually won the lock.
  // Repair and losing requests never re-notify.
  if (!notifyWaitlist) return out;
  try {
    const entries = await db.ItemWaitlist.filter({ item_id: itemId, notified: false });
    for (const entry of entries || []) {
      try {
        await db.Notification.create({
          user_id: entry.user_id,
          type: 'item_available',
          title: 'Item now in progress',
          message: `The item "${agreement.item_title}" is now in progress. You will be notified if it becomes available again.`,
          related_id: itemId,
          related_type: 'item',
          link_url: `/itemdetail?id=${itemId}`,
          from_user_id: actorId,
          from_user_name: 'Swap4Work'
        });
      } catch (e) { /* best-effort */ }
      try {
        await db.ItemWaitlist.update(entry.id, { notified: true, notified_date: new Date().toISOString() });
      } catch (e) { /* best-effort */ }
    }
  } catch (e) { /* waitlist is best-effort */ }

  return out;
}

/**
 * Confirms the caller's side of an agreement's terms, and locks the agreement
 * when both participants have confirmed.
 *
 * The caller names only a negotiation or an agreement. Participant identity,
 * role, the field written and the recipient of every side effect are derived
 * from stored records.
 */
export async function confirmAgreementTerms(db: any, opts: {
  userId: string;
  negotiationId?: string | null;
  agreementId?: string | null;
  now?: () => string;
}) {
  const now = opts.now || (() => new Date().toISOString());
  const userId = opts.userId;
  const negotiationId = opts.negotiationId || null;
  const agreementId = opts.agreementId || null;

  if (!userId) return fail(401, 'Unauthorized');
  if (!negotiationId && !agreementId) {
    return fail(400, 'negotiation_id or agreement_id is required');
  }

  // ---- the negotiation, when the caller came from the conversation ----
  let negotiation: any = null;
  if (negotiationId) {
    negotiation = first(await db.Negotiation.filter({ id: negotiationId }));
    if (!negotiation) return fail(404, 'Negotiation not found');
    if (negotiation.offerer_id !== userId && negotiation.bidder_id !== userId) {
      return fail(403, 'Forbidden');
    }
    if (!NEGOTIATION_READY_STATUSES.includes(negotiation.status)) {
      return fail(400, 'The offer must be accepted before the agreement can be confirmed');
    }
  }

  // ---- the agreement: named directly, or the one belonging to the negotiation ----
  let agreement: any = null;
  if (agreementId) {
    agreement = first(await db.Agreement.filter({ id: agreementId }));
    if (!agreement) return fail(404, 'Agreement not found');
  }
  if (!agreement && negotiation) {
    const rows = await db.Agreement.filter({ item_id: negotiation.item_id });
    agreement = (rows || [])
      .filter((a: any) => a.offerer_id === negotiation.offerer_id
        && a.worker_id === negotiation.bidder_id
        && LIVE_AGREEMENT_STATUSES.includes(a.status))
      .sort(byCreated)[0] || null;
  }

  // Confirming from the agreement side (the chat page) still converts the
  // negotiation on lock, so the matching one is resolved from stored records.
  if (!negotiation && agreement) {
    const rows = await db.Negotiation.filter({ item_id: agreement.item_id });
    negotiation = (rows || []).find((n: any) =>
      n.offerer_id === agreement.offerer_id
      && n.bidder_id === agreement.worker_id
      && NEGOTIATION_READY_STATUSES.includes(n.status)
    ) || null;
  }

  // Participant role comes from the agreement when it exists, otherwise from the
  // negotiation the caller already had to belong to.
  const role = agreement ? roleFor(agreement, userId) : (negotiation
    ? (userId === negotiation.offerer_id ? 'offerer' : 'worker')
    : null);
  if (!role) return fail(403, 'Forbidden');

  const itemId = (agreement && agreement.item_id) || (negotiation && negotiation.item_id);
  const item = itemId ? first(await db.Item.filter({ id: itemId })) : null;

  if (!agreement) {
    if (!negotiation || !item) return fail(400, 'Invalid agreement');
    // The other participant is confirming for the first time: the agreement is
    // created from the stored negotiation with only the caller's own side
    // marked, so it stays proposed and waiting.
    try {
      const created = await db.Agreement.create({
        item_id: negotiation.item_id,
        item_title: negotiation.item_title,
        offerer_id: negotiation.offerer_id,
        offerer_name: negotiation.offerer_name,
        worker_id: negotiation.bidder_id,
        worker_name: negotiation.bidder_name,
        agreed_hours: Number(negotiation.counter_offer_hours || negotiation.initial_offer_hours) || 0,
        task_description: negotiation.work_type || '',
        status: CONFIRMABLE_STATUS,
        offerer_agreed: role === 'offerer',
        worker_agreed: role === 'worker',
        target_listing_type: item.listing_type || negotiation.target_listing_type || null,
        offer_mode: negotiation.offer_mode || (negotiation.offered_listing_id ? 'listing' : 'custom'),
        offered_description: negotiation.offered_description || null,
        offered_listing_id: negotiation.offered_listing_id || null,
        offered_listing_title: negotiation.offered_listing_title || null,
        offered_listing_type: negotiation.offered_listing_type || null
      });

      // Two simultaneous first confirmations can each create a row (entities have
      // no unique constraint). The earliest row owns the exchange; the loser
      // retires the row it just created, which holds nothing but the snapshot.
      const siblings = (await db.Agreement.filter({ item_id: negotiation.item_id }) || [])
        .filter((a: any) => a.offerer_id === negotiation.offerer_id
          && a.worker_id === negotiation.bidder_id
          && LIVE_AGREEMENT_STATUSES.includes(a.status));
      const owner = siblings.slice().sort(byCreated)[0];
      if (owner && owner.id !== created.id) {
        try {
          await db.Agreement.delete(created.id);
        } catch (e) { /* the duplicate is inert either way */ }
        agreement = owner;
      } else {
        agreement = created;
      }
    } catch (e) {
      return fail(503, 'The agreement could not be created. Please try again.');
    }
  }

  // ---- trust checks on the stored records ----
  if (isSelfDealt(agreement)) return fail(400, 'Invalid agreement');
  if (!item || item.offerer_id !== agreement.offerer_id) return fail(400, 'Invalid agreement');
  if (negotiation && (negotiation.item_id !== agreement.item_id
    || negotiation.offerer_id !== agreement.offerer_id
    || negotiation.bidder_id !== agreement.worker_id)) {
    return fail(400, 'Invalid agreement');
  }
  if (INELIGIBLE_STATUSES.includes(agreement.status)) {
    return fail(400, 'This agreement can no longer be confirmed');
  }

  const agreementIdFinal = agreement.id;
  const myField = confirmationField(role);

  // ---- the authoritative confirmation: one server-only ledger row per member ----
  try {
    const existing = await db.AgreementTermsConfirmation.filter({
      agreement_id: agreementIdFinal,
      user_id: userId
    });
    if (!existing || existing.length === 0) {
      await db.AgreementTermsConfirmation.create({
        agreement_id: agreementIdFinal,
        user_id: userId,
        role,
        confirmed_date: now()
      });
    }
  } catch (e) {
    return fail(503, 'Your confirmation could not be recorded. Please try again.');
  }

  // ---- the display mirror (own field only), conditional so it is idempotent ----
  try {
    await db.Agreement.updateMany(
      { id: agreementIdFinal, [myField]: { $ne: true } },
      { $set: { [myField]: true } }
    );
  } catch (e) { /* the ledger already holds the confirmation; the mirror is display-only */ }

  const fresh = first(await db.Agreement.filter({ id: agreementIdFinal })) || agreement;
  const confirmations = await db.AgreementTermsConfirmation.filter({ agreement_id: agreementIdFinal });
  const confirmedIds = (confirmations || []).map((c: any) => c.user_id);
  const both = bothConfirmed(fresh, confirmedIds);

  // Already past the lock: report the settled state and repair a side effect a
  // previous attempt could not finish. No lock, no waitlist, no re-notification.
  // Both ledger confirmations must exist, so a status set directly on the record
  // can never drive the item reservation or the negotiation conversion.
  if (fresh.status !== CONFIRMABLE_STATUS) {
    if (!both) return fail(400, 'This agreement is not waiting for confirmation');
    if (SETTLED_STATUSES.includes(fresh.status)) {
      return {
        ok: true,
        httpStatus: 200,
        role,
        agreement_id: agreementIdFinal,
        both_confirmed: true,
        locked: true,
        already_locked: true,
        status: fresh.status,
        partial: false
      };
    }
    const sideEffects = await applyLockSideEffects(db, {
      agreement: fresh, itemId, negotiationId, actorId: userId, notifyWaitlist: false
    });
    return {
      ok: true,
      httpStatus: 200,
      role,
      agreement_id: agreementIdFinal,
      both_confirmed: true,
      locked: true,
      already_locked: true,
      status: fresh.status,
      ...sideEffects,
      partial: !sideEffects.item_reserved || !sideEffects.negotiation_converted
    };
  }

  if (!both) {
    return {
      ok: true,
      httpStatus: 200,
      role,
      agreement_id: agreementIdFinal,
      both_confirmed: false,
      locked: false,
      status: fresh.status
    };
  }

  // ---- both confirmed: the lock is the single atomic transition ----
  // Mirrors are re-derived from the ledger immediately before locking, so a stale
  // or forged mirror can neither block nor cause the transition.
  let locked = false;
  try {
    await db.Agreement.updateMany(
      { id: agreementIdFinal, status: CONFIRMABLE_STATUS },
      { $set: { offerer_agreed: true, worker_agreed: true } }
    );
    const lock = await db.Agreement.updateMany(
      { id: agreementIdFinal, status: CONFIRMABLE_STATUS, offerer_agreed: true, worker_agreed: true },
      {
        $set: {
          status: 'locked',
          is_locked: true,
          start_date: now(),
          history: [
            ...(fresh.history || []),
            {
              timestamp: now(),
              actor_id: userId,
              actor_name: null,
              action: 'agreement_locked',
              message: 'Agreement locked - work can now begin'
            }
          ]
        }
      }
    );
    locked = lock.updated === 1;
  } catch (e) {
    // The confirmation is recorded; only the lock failed. Reporting an error lets
    // the member retry, and the retry completes the transition without repeats.
    return fail(503, 'The agreement could not be locked. Please try again.');
  }

  // Another request locked it first: do not repeat the side effects.
  if (!locked) {
    const current = first(await db.Agreement.filter({ id: agreementIdFinal })) || fresh;
    const sideEffects = await applyLockSideEffects(db, {
      agreement: current, itemId, negotiationId, actorId: userId, notifyWaitlist: false
    });
    return {
      ok: true,
      httpStatus: 200,
      role,
      agreement_id: agreementIdFinal,
      both_confirmed: true,
      locked: current.status !== CONFIRMABLE_STATUS,
      already_locked: true,
      status: current.status,
      ...sideEffects,
      partial: !sideEffects.item_reserved || !sideEffects.negotiation_converted
    };
  }

  const sideEffects = await applyLockSideEffects(db, {
    agreement: fresh, itemId, negotiationId, actorId: userId, notifyWaitlist: true
  });
  return {
    ok: true,
    httpStatus: 200,
    role,
    agreement_id: agreementIdFinal,
    both_confirmed: true,
    locked: true,
    already_locked: false,
    status: 'locked',
    ...sideEffects,
    partial: !sideEffects.item_reserved || !sideEffects.negotiation_converted
  };
}