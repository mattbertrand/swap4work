// Recipient resolution for threaded messages.
//
// A message belongs to a negotiation or an agreement, and that stored record is
// the only authority for who the message is for. The client may still send a
// recipient id, but it is treated as an assertion: it must match the recipient
// derived from the thread, and it is never used to choose it.
//
// Pure on purpose (no SDK imports) so the authorization rule can be tested with
// synthetic records outside the backend runtime.

export type MessageThreadKind = 'negotiation' | 'agreement';

export type MessageThreadRecord = {
  offerer_id?: string | null;
  bidder_id?: string | null;
  worker_id?: string | null;
};

export type RecipientResolution =
  | { ok: true; recipientId: string }
  | { ok: false; status: number; error: string };

function participantsOf(kind: MessageThreadKind, record: MessageThreadRecord) {
  return kind === 'negotiation'
    ? { first: record.offerer_id, second: record.bidder_id }
    : { first: record.offerer_id, second: record.worker_id };
}

export function resolveMessageRecipient({ kind, record, senderId, assertedRecipientId = '' }: {
  kind: MessageThreadKind;
  record: MessageThreadRecord | null | undefined;
  senderId: string;
  assertedRecipientId?: string;
}): RecipientResolution {
  if (!record) return { ok: false, status: 404, error: 'Conversation not found' };

  const { first, second } = participantsOf(kind, record);
  if (!senderId || (senderId !== first && senderId !== second)) {
    return { ok: false, status: 403, error: 'Forbidden' };
  }

  const recipientId = senderId === first ? second : first;
  // A thread with no counterparty (or the same person on both sides) cannot
  // address anyone, so it is rejected rather than delivered to the sender.
  if (!recipientId || recipientId === senderId) {
    return { ok: false, status: 400, error: 'Invalid conversation' };
  }

  if (assertedRecipientId && assertedRecipientId !== recipientId) {
    return { ok: false, status: 403, error: 'Forbidden' };
  }

  return { ok: true, recipientId };
}