// Isolated authorization tests for threaded message recipients.
//
// Synthetic users and records only: no database, no backend function, no email
// provider. Run with: node --test tests/
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolveMessageRecipient } from '../base44/shared/messageRecipients.ts';

// Synthetic members
const ALICE = 'user-alice'; // negotiation offerer / agreement offerer
const BOB = 'user-bob';     // negotiation bidder / agreement worker
const CAROL = 'user-carol'; // unrelated third user
const DAVE = 'user-dave';   // participant of another negotiation

const NEG = { id: 'neg-1', offerer_id: ALICE, bidder_id: BOB };
const OTHER_NEG = { id: 'neg-2', offerer_id: CAROL, bidder_id: DAVE };
const AGR = { id: 'agr-1', offerer_id: ALICE, worker_id: BOB };

// A. Valid negotiation participant messaging the other participant
test('A: negotiation participants resolve to each other', () => {
  assert.deepEqual(
    resolveMessageRecipient({ kind: 'negotiation', record: NEG, senderId: BOB, assertedRecipientId: ALICE }),
    { ok: true, recipientId: ALICE }
  );
  assert.deepEqual(
    resolveMessageRecipient({ kind: 'negotiation', record: NEG, senderId: ALICE, assertedRecipientId: BOB }),
    { ok: true, recipientId: BOB }
  );
  // No assertion supplied: still derives the counterparty
  assert.deepEqual(
    resolveMessageRecipient({ kind: 'negotiation', record: NEG, senderId: ALICE }),
    { ok: true, recipientId: BOB }
  );
});

// B. Valid agreement participant messaging the other participant
test('B: agreement participants resolve to each other', () => {
  assert.deepEqual(
    resolveMessageRecipient({ kind: 'agreement', record: AGR, senderId: BOB, assertedRecipientId: ALICE }),
    { ok: true, recipientId: ALICE }
  );
  assert.deepEqual(
    resolveMessageRecipient({ kind: 'agreement', record: AGR, senderId: ALICE, assertedRecipientId: BOB }),
    { ok: true, recipientId: BOB }
  );
});

// C. Authenticated user who is not a participant
test('C: non-participant is rejected', () => {
  const neg = resolveMessageRecipient({ kind: 'negotiation', record: NEG, senderId: CAROL, assertedRecipientId: ALICE });
  assert.equal(neg.ok, false);
  assert.equal(neg.status, 403);

  const agr = resolveMessageRecipient({ kind: 'agreement', record: AGR, senderId: DAVE, assertedRecipientId: ALICE });
  assert.equal(agr.ok, false);
  assert.equal(agr.status, 403);
});

// D. Sender supplies their own user ID as recipient
test('D: sender cannot address themselves', () => {
  const assertedSelf = resolveMessageRecipient({ kind: 'negotiation', record: NEG, senderId: ALICE, assertedRecipientId: ALICE });
  assert.equal(assertedSelf.ok, false);
  assert.equal(assertedSelf.status, 403);

  // A thread with the same person on both sides addresses nobody
  const selfDealt = resolveMessageRecipient({
    kind: 'agreement',
    record: { offerer_id: ALICE, worker_id: ALICE },
    senderId: ALICE
  });
  assert.equal(selfDealt.ok, false);
  assert.equal(selfDealt.status, 400);
});

// E. Sender supplies an unrelated third user's ID
test('E: unrelated recipient assertion is rejected', () => {
  const res = resolveMessageRecipient({ kind: 'negotiation', record: NEG, senderId: ALICE, assertedRecipientId: CAROL });
  assert.equal(res.ok, false);
  assert.equal(res.status, 403);

  const agr = resolveMessageRecipient({ kind: 'agreement', record: AGR, senderId: BOB, assertedRecipientId: DAVE });
  assert.equal(agr.ok, false);
  assert.equal(agr.status, 403);
});

// F. Correct recipient but a manipulated thread ID
test('F: swapping the thread is rejected', () => {
  // ALICE asserts the right recipient for her own thread but names a thread she
  // is not part of.
  const res = resolveMessageRecipient({ kind: 'negotiation', record: OTHER_NEG, senderId: ALICE, assertedRecipientId: BOB });
  assert.equal(res.ok, false);
  assert.equal(res.status, 403);

  // BOB naming a thread between two other members
  const res2 = resolveMessageRecipient({ kind: 'negotiation', record: OTHER_NEG, senderId: BOB, assertedRecipientId: CAROL });
  assert.equal(res2.ok, false);
  assert.equal(res2.status, 403);

  // A negotiation record cannot be used as an agreement thread either
  const res3 = resolveMessageRecipient({ kind: 'agreement', record: NEG, senderId: ALICE, assertedRecipientId: BOB });
  assert.equal(res3.ok, false);
});

// G. Missing or deleted negotiation/agreement
test('G: missing thread is not found', () => {
  assert.deepEqual(
    resolveMessageRecipient({ kind: 'negotiation', record: null, senderId: ALICE, assertedRecipientId: BOB }),
    { ok: false, status: 404, error: 'Conversation not found' }
  );
  assert.deepEqual(
    resolveMessageRecipient({ kind: 'agreement', record: undefined, senderId: ALICE }),
    { ok: false, status: 404, error: 'Conversation not found' }
  );
  // A record with no participants at all
  const empty = resolveMessageRecipient({ kind: 'negotiation', record: {}, senderId: ALICE });
  assert.equal(empty.ok, false);
  assert.equal(empty.status, 403);
});

// H. Missing or invalid recipient on the thread
test('H: thread without a counterparty is rejected', () => {
  const missingBidder = resolveMessageRecipient({
    kind: 'negotiation',
    record: { offerer_id: ALICE, bidder_id: null },
    senderId: ALICE
  });
  assert.equal(missingBidder.ok, false);
  assert.equal(missingBidder.status, 400);

  const missingWorker = resolveMessageRecipient({
    kind: 'agreement',
    record: { offerer_id: ALICE },
    senderId: ALICE
  });
  assert.equal(missingWorker.ok, false);
  assert.equal(missingWorker.status, 400);
});

// The handler must authorize before it writes anything, and every write must
// use the derived recipient.
test('handler authorizes before any message, notification or email write', () => {
  const src = readFileSync(new URL('../base44/functions/sendMessage/entry.ts', import.meta.url), 'utf8');
  const authorize = src.indexOf('resolveMessageRecipient({');
  assert.ok(authorize > 0, 'handler must call the resolver');

  for (const write of ['db.Message.create(', 'db.Notification.create(', 'sendMessageEmail(']) {
    const at = src.indexOf(write);
    assert.ok(at > authorize, `${write} must come after authorization`);
  }

  assert.equal(src.includes('to_user_id: recipientId'), true);
  assert.equal(/to_user_id:\s*toUserId/.test(src), false);
  assert.equal(/userId:\s*toUserId/.test(src), false);
  assert.equal(/:\$\{toUserId\}/.test(src), false);
  assert.equal(/\btoUserId\b/.test(src), false);
});