// Authoritative dispute-opening transition.
//
// Opening a dispute is a lifecycle transition owned by the server. The caller
// only names the agreement and supplies the dispute's own fields (reason and
// description). Who opened it, whether they are a participant, whether the
// agreement may be disputed at all, and the resulting status are all derived
// from stored records — a supplied opened_by, user id, name or role is never
// read.
//
// Concurrency: the Agreement transition is ONE conditional write that only
// matches an eligible status, so of two simultaneous requests exactly one
// performs it (the same conditional-write basis used by Stage 4A). The dispute
// record is created first and retired again when the transition does not apply,
// so a losing or stale request never leaves a second active dispute behind.
// Base44 has no unique constraint, so this is conditional-write convergence,
// not a database guarantee.
//
// Partial failure: if the dispute row is created but the transition does not
// happen, the row is retired (best effort) and the caller gets a clear error.
// If that retirement also fails, the next call recognises the existing active
// dispute and finishes the transition instead of adding a second one.

export const DISPUTE_REASONS = [
  'work_quality',
  'hours_dispute',
  'item_condition',
  'no_show',
  'owner_withdrew_item',
  'worker_stopped_working',
  'item_condition_changed',
  'cancelled_without_consent',
  'other'
];

// The states in which a dispute may be opened. This matches what the product
// already offered (the dispute option appears on the in-progress agreement
// conversation only): work has started and neither side has finished.
export const ELIGIBLE_DISPUTE_STATUSES = ['locked', 'in_progress'];

// A dispute that has not been decided yet. Resolved/closed disputes are history
// and never block a later dispute.
export const ACTIVE_DISPUTE_STATUSES = ['open', 'under_review'];

const MAX_DESCRIPTION = 2000;

function fail(httpStatus: number, error: string) {
  return { ok: false, httpStatus, error };
}

function first(rows: any) {
  return (rows || [])[0] || null;
}

// A clear message for the status that blocked the request.
export function disputeStatusError(status: string) {
  if (status === 'completed') return 'This agreement is already completed.';
  if (status === 'cancelled' || status === 'cancelled_mutual') return 'This agreement was cancelled.';
  if (status === 'disputed') return 'This agreement is already under dispute.';
  if (status === 'proposed') return 'A dispute can only be opened once the agreement is in progress.';
  if (status === 'ready_for_handover') return 'The work is already finished. Confirm the handover instead of opening a dispute.';
  return 'This agreement cannot be disputed right now.';
}

async function activeDisputes(db: any, agreementId: string) {
  const rows = await db.Dispute.filter({
    agreement_id: agreementId,
    status: { $in: ACTIVE_DISPUTE_STATUSES }
  });
  return rows || [];
}

// One conditional write owns the transition: it only matches an eligible
// status, so a stale or losing request changes nothing.
async function transitionToDisputed(db: any, agreement: any, actor: { userId: string; name: string }, reason: string) {
  const res = await db.Agreement.updateMany(
    { id: agreement.id, status: { $in: ELIGIBLE_DISPUTE_STATUSES } },
    {
      $set: {
        status: 'disputed',
        history: [
          ...(agreement.history || []),
          {
            timestamp: new Date().toISOString(),
            actor_id: actor.userId,
            actor_name: actor.name,
            action: 'dispute_opened',
            message: `Dispute opened: ${reason}`
          }
        ]
      }
    }
  );
  return res.updated === 1;
}

// Removes the row this request just created, so a rejected or losing attempt
// leaves nothing behind. Never touches a row it did not create.
async function retireOwnDispute(db: any, disputeId: string) {
  if (!disputeId) return false;
  try {
    await db.Dispute.delete(disputeId);
    return true;
  } catch (e) {
    return false;
  }
}

/**
 * Opens a dispute for one agreement on behalf of the authenticated participant.
 *
 * Returns { ok, httpStatus, ... }. Never throws.
 */
export async function openAgreementDispute(db: any, opts: {
  userId: string;
  agreementId?: string | null;
  reason?: string | null;
  description?: string | null;
}) {
  const userId = opts.userId;
  const agreementId = String(opts.agreementId || '');
  const reason = String(opts.reason || '');
  // The schema has no length limit; the description is capped the way the other
  // lifecycle functions cap free text, so a long report is kept, not rejected.
  const description = String(opts.description || '').trim().slice(0, MAX_DESCRIPTION);

  if (!userId) return fail(401, 'Unauthorized');
  if (!agreementId) return fail(400, 'agreement_id is required');
  if (!DISPUTE_REASONS.includes(reason)) return fail(400, 'Select a valid reason for the dispute');
  if (!description) {
    return fail(400, 'Describe the problem so the other member and our team can review it');
  }

  const agreement = first(await db.Agreement.filter({ id: agreementId }));
  if (!agreement) return fail(404, 'Agreement not found');
  // The same member on both sides can never be a real exchange.
  if (agreement.offerer_id === agreement.worker_id) return fail(400, 'Invalid agreement');

  const isOfferer = userId === agreement.offerer_id;
  const isWorker = userId === agreement.worker_id;
  if (!isOfferer && !isWorker) return fail(403, 'Forbidden');

  const actorName = first(await db.User.filter({ id: userId }))?.full_name || 'A member';
  const actor = { userId, name: actorName };

  // A dispute that is already active is recognised, never duplicated.
  const existing = await activeDisputes(db, agreementId);
  if (existing.length > 0) {
    if (agreement.status === 'disputed') {
      return {
        ok: true,
        httpStatus: 200,
        already_open: true,
        repaired: false,
        dispute_id: existing[0].id,
        status: 'disputed'
      };
    }
    // The record exists but the agreement never moved (a previous attempt was
    // interrupted). Finish the transition instead of adding a second dispute.
    if (!ELIGIBLE_DISPUTE_STATUSES.includes(agreement.status)) {
      return fail(409, disputeStatusError(agreement.status));
    }
    const repaired = await transitionToDisputed(db, agreement, actor, reason);
    if (!repaired) {
      return fail(409, 'This agreement changed while the dispute was being opened. Reload and try again.');
    }
    return {
      ok: true,
      httpStatus: 200,
      already_open: true,
      repaired: true,
      dispute_id: existing[0].id,
      status: 'disputed'
    };
  }

  // Nothing active yet: only an eligible agreement may be disputed.
  if (!ELIGIBLE_DISPUTE_STATUSES.includes(agreement.status)) {
    return fail(409, disputeStatusError(agreement.status));
  }

  let created = null;
  try {
    created = await db.Dispute.create({
      agreement_id: agreementId,
      opened_by: userId,
      opened_by_name: actorName,
      reason,
      description,
      status: 'open'
    });
  } catch (e) {
    return fail(503, 'The dispute could not be recorded. Please try again.');
  }

  let won = false;
  try {
    won = await transitionToDisputed(db, agreement, actor, reason);
  } catch (e) {
    // The transition failed: retire the row we just created so the state stays
    // honest. If even that fails, the retry recognises the active dispute and
    // completes the transition (see above) without creating a duplicate.
    await retireOwnDispute(db, created.id);
    return fail(503, 'The dispute could not be opened. Please try again.');
  }

  if (!won) {
    const current = first(await db.Agreement.filter({ id: agreementId })) || agreement;
    if (current.status === 'disputed') {
      // Another request won the transition: ours is the duplicate row.
      const others = (await activeDisputes(db, agreementId)).filter((d: any) => d.id !== created.id);
      if (others.length > 0) {
        await retireOwnDispute(db, created.id);
        return {
          ok: true,
          httpStatus: 200,
          already_open: true,
          repaired: false,
          dispute_id: others[0].id,
          status: 'disputed'
        };
      }
      // Only our own row is active, so the stored state is consistent.
      return {
        ok: true,
        httpStatus: 200,
        already_open: true,
        repaired: true,
        dispute_id: created.id,
        status: 'disputed'
      };
    }
    await retireOwnDispute(db, created.id);
    return fail(409, disputeStatusError(current.status));
  }

  return {
    ok: true,
    httpStatus: 200,
    already_open: false,
    repaired: false,
    dispute_id: created.id,
    status: 'disputed'
  };
}