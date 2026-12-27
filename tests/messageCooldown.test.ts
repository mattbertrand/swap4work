// Stage 3: rolling 30-minute cooldown for new-message emails.
//
// Every test uses synthetic records and a mock provider. Nothing here touches a
// database, a backend function, a workflow or the email provider.
// Run with: node --test tests/
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  sendMessageEmail,
  messageCooldownActive,
  retryDelivery,
  claimDelivery,
  markDispatched,
  finishSent,
  MESSAGE_COOLDOWN_MS,
} from '../base44/shared/email.ts';
import { fakeDb, fakeBase44, minutesFromNow } from './fakeLedger.ts';

const THREAD = 'neg-1';
const OTHER_THREAD = 'neg-2';
const R1 = 'user-1';
const R2 = 'user-2';

function setup(provider?: (args: any) => Promise<any>) {
  const db = fakeDb();
  db.seed('User', { id: R1, email: 'one@example.test', language: 'en', email_prefs: {} });
  db.seed('User', { id: R2, email: 'two@example.test', language: 'en', email_prefs: {} });
  const { base44, calls } = fakeBase44(db, provider);
  return { db, base44, calls };
}

function message(overrides: Record<string, any> = {}) {
  return {
    threadId: THREAD,
    recipientId: R1,
    linkPath: `/negotiation?id=${THREAD}`,
    relatedType: 'negotiation',
    vars: { name: 'Ana B.', title: 'A cordless drill' },
    ...overrides,
  };
}

function bucketKey(offset = 0) {
  return Math.floor(Date.now() / MESSAGE_COOLDOWN_MS) - offset;
}

// A previous message email that the provider accepted `minutesAgo` ago.
function seedSent(db: any, opts: {
  threadId?: string;
  userId?: string;
  minutesAgo: number;
  bucketOffset?: number;
  status?: string;
  outcome?: string;
}) {
  const { threadId = THREAD, userId = R1, minutesAgo, bucketOffset = 1, status = 'sent', outcome = 'delivered' } = opts;
  const at = new Date(Date.now() - minutesAgo * 60 * 1000).toISOString();
  return db.seed('EmailDelivery', {
    dedupe_key: `message_new:${threadId}:${userId}:${bucketKey(bucketOffset)}`,
    user_id: userId,
    recipient_email: 'member@example.test',
    event_type: 'message_new',
    category: 'transactional_activity',
    related_id: threadId,
    related_type: 'negotiation',
    status,
    outcome,
    send_state: status === 'pending' ? 'none' : 'dispatched',
    attempts: 1,
    sent_at: status === 'sent' ? at : undefined,
    send_started_at: status === 'held' ? at : undefined,
    last_attempt_at: at,
    language: 'en',
    created_date: at,
  });
}

function deliveryRows(db: any) {
  return db.rows('EmailDelivery');
}

// A. First message ----------------------------------------------------------
test('A: the first message sends exactly one email', async () => {
  const { db, base44, calls } = setup();
  const result = await sendMessageEmail(base44, message());

  assert.equal(result.status, 'sent');
  assert.equal(calls.length, 1);

  const rows = deliveryRows(db);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].status, 'sent');
  assert.equal(rows[0].related_id, THREAD, 'scoped to the conversation');
  assert.equal(rows[0].user_id, R1, 'scoped to the recipient');
  assert.equal(rows[0].event_type, 'message_new');
});

test('A2: the email carries no message contents', async () => {
  const { base44, calls } = setup();
  await sendMessageEmail(base44, message());
  const variables = calls[0].variables;
  assert.equal(variables.text, undefined);
  assert.equal(variables.message, undefined);
  assert.ok(!JSON.stringify(variables).includes('secret'), 'no message body is passed to the provider');
  assert.equal(variables.heading.length > 0, true);
});

// B. Rolling cooldown -------------------------------------------------------
test('B: a message 10 minutes later sends nothing', async () => {
  const { db, base44, calls } = setup();
  seedSent(db, { minutesAgo: 10 });

  const result = await sendMessageEmail(base44, message());
  assert.deepEqual(result, { status: 'skipped', reason: 'cooldown' });
  assert.equal(calls.length, 0);
  assert.equal(deliveryRows(db).length, 1, 'no second ledger row is created');
});

// C. Cooldown expiry --------------------------------------------------------
test('C: a message after 30 minutes sends again', async () => {
  const { db, base44, calls } = setup();
  seedSent(db, { minutesAgo: 31 });

  const result = await sendMessageEmail(base44, message());
  assert.equal(result.status, 'sent');
  assert.equal(calls.length, 1);
  assert.equal(deliveryRows(db).filter((r: any) => r.status === 'sent').length, 2);
});

test('C2: the window is measured from acceptance, not from the row being created', async () => {
  const { db, base44, calls } = setup();
  // Row created 40 minutes ago but accepted only 5 minutes ago.
  const row = seedSent(db, { minutesAgo: 5 });
  row.created_date = new Date(Date.now() - 40 * 60 * 1000).toISOString();

  const result = await sendMessageEmail(base44, message());
  assert.deepEqual(result, { status: 'skipped', reason: 'cooldown' });
  assert.equal(calls.length, 0);
});

// D. Bucket boundary --------------------------------------------------------
test('D: a message just after a half-hour boundary is still throttled', async () => {
  const { db, base44, calls } = setup();
  // Accepted one minute ago, in the PREVIOUS half-hour bucket.
  const previous = seedSent(db, { minutesAgo: 1, bucketOffset: 1 });
  const currentBucket = bucketKey(0);
  assert.ok(
    previous.dedupe_key.endsWith(`:${bucketKey(1)}`),
    'the earlier email belongs to the previous bucket'
  );
  assert.notEqual(bucketKey(1), currentBucket, 'the two messages sit in different buckets');

  const result = await sendMessageEmail(base44, message());
  assert.deepEqual(result, { status: 'skipped', reason: 'cooldown' });
  assert.equal(calls.length, 0, 'crossing the boundary sends nothing');
});

test('D2: a boundary crossing more than 30 minutes after acceptance sends', async () => {
  const { db, base44, calls } = setup();
  seedSent(db, { minutesAgo: 30.5, bucketOffset: 1 });
  const result = await sendMessageEmail(base44, message());
  assert.equal(result.status, 'sent');
  assert.equal(calls.length, 1);
});

// E. Independent conversations ---------------------------------------------
test('E: two conversations have independent cooldowns', async () => {
  const { db, base44, calls } = setup();
  seedSent(db, { threadId: THREAD, minutesAgo: 5 });

  const blocked = await sendMessageEmail(base44, message());
  assert.equal(blocked.reason, 'cooldown');

  const allowed = await sendMessageEmail(base44, message({ threadId: OTHER_THREAD }));
  assert.equal(allowed.status, 'sent');
  assert.equal(calls.length, 1);
  assert.equal(deliveryRows(db).filter((r: any) => r.related_id === OTHER_THREAD).length, 1);
});

// F. Independent recipients -------------------------------------------------
test('F: two recipients have independent cooldowns', async () => {
  const { db, base44, calls } = setup();
  seedSent(db, { userId: R1, minutesAgo: 5 });

  const blocked = await sendMessageEmail(base44, message({ recipientId: R1 }));
  assert.equal(blocked.reason, 'cooldown');

  const allowed = await sendMessageEmail(base44, message({ recipientId: R2 }));
  assert.equal(allowed.status, 'sent');
  assert.equal(calls.length, 1);
});

// G. Definite provider failure ---------------------------------------------
test('G: a definite failure does not start a cooldown', async () => {
  const { db, base44, calls } = setup();
  const failed = db.seed('EmailDelivery', {
    dedupe_key: `message_new:${THREAD}:${R1}:${bucketKey(1)}`,
    user_id: R1,
    recipient_email: 'one@example.test',
    event_type: 'message_new',
    category: 'transactional_activity',
    related_id: THREAD,
    status: 'failed',
    outcome: 'retryable',
    send_state: 'claimed',
    attempts: 1,
    error_code: 'rate_limited',
    language: 'en',
    last_attempt_at: new Date(Date.now() - 60 * 1000).toISOString(),
    created_date: new Date(Date.now() - 60 * 1000).toISOString(),
  });

  const result = await sendMessageEmail(base44, message());
  assert.equal(result.status, 'sent');
  assert.equal(calls.length, 1);
  assert.equal(deliveryRows(db).find((r: any) => r.id === failed.id).outcome, 'retryable');
});

// H. Ambiguous provider outcome --------------------------------------------
test('H: a held (ambiguous) email blocks a duplicate and is not resent', async () => {
  const { db, base44, calls } = setup();
  const held = seedSent(db, { minutesAgo: 2, status: 'held', outcome: 'ambiguous' });

  const result = await sendMessageEmail(base44, message());
  assert.deepEqual(result, { status: 'skipped', reason: 'cooldown' });
  assert.equal(calls.length, 0);
  assert.equal(deliveryRows(db).find((r: any) => r.id === held.id).status, 'held', 'the held row is untouched');
});

test('H2: an uncertain send result is held, and the next message does not resend', async () => {
  const { db, base44, calls } = setup(async () => {
    throw Object.assign(new Error('provider timeout'), { name: 'TimeoutError' });
  });

  const first = await sendMessageEmail(base44, message());
  assert.equal(first.status, 'held');
  assert.equal(first.reason, 'provider_outcome_unknown');
  const row = deliveryRows(db)[0];
  assert.equal(row.status, 'held');
  assert.equal(row.outcome, 'ambiguous');
  assert.equal(row.claim_token, undefined);

  const second = await sendMessageEmail(base44, message());
  assert.deepEqual(second, { status: 'skipped', reason: 'cooldown' });
  assert.equal(calls.length, 1, 'never resent automatically');
  assert.equal(deliveryRows(db).length, 1);
});

// I. Concurrent messages ----------------------------------------------------
test('I: two nearly simultaneous messages send at most one email', async () => {
  const { db, base44, calls } = setup();

  const results = await Promise.all([
    sendMessageEmail(base44, message()),
    sendMessageEmail(base44, message()),
  ]);

  assert.equal(calls.length, 1, 'exactly one provider call');
  assert.equal(deliveryRows(db).filter((r: any) => r.status === 'sent').length, 1);
  assert.equal(results.filter((r: any) => r.status === 'sent').length, 1);
});

test('I2: a message that loses the cooldown race releases its claim instead of sending', async () => {
  const { db, base44, calls } = setup();
  // Another worker is already dispatching this conversation's email.
  const inFlight = db.seed('EmailDelivery', {
    dedupe_key: `message_new:${THREAD}:${R1}:${bucketKey(0)}`,
    user_id: R1,
    recipient_email: 'one@example.test',
    event_type: 'message_new',
    category: 'transactional_activity',
    related_id: THREAD,
    status: 'processing',
    outcome: 'retryable',
    send_state: 'claimed',
    claim_token: 'worker-a',
    claimed_at: new Date().toISOString(),
    claim_expires_at: minutesFromNow(5),
    attempts: 1,
    language: 'en',
  });

  const result = await sendMessageEmail(base44, message());
  assert.deepEqual(result, { status: 'skipped', reason: 'cooldown' });
  assert.equal(calls.length, 0);
  assert.equal(deliveryRows(db).find((r: any) => r.id === inFlight.id).claim_token, 'worker-a');
});

// J. Retry behavior ---------------------------------------------------------
test('J: a legitimate retry sends once and then starts the cooldown', async () => {
  const { db, base44, calls } = setup();
  const failed = db.seed('EmailDelivery', {
    dedupe_key: `message_new:${THREAD}:${R1}:${bucketKey(1)}`,
    user_id: R1,
    recipient_email: 'one@example.test',
    event_type: 'message_new',
    category: 'transactional_activity',
    related_id: THREAD,
    status: 'failed',
    outcome: 'retryable',
    send_state: 'claimed',
    attempts: 1,
    language: 'en',
    last_attempt_at: new Date(Date.now() - 20 * 60 * 1000).toISOString(),
    created_date: new Date(Date.now() - 20 * 60 * 1000).toISOString(),
    payload: {
      copy: { subject: 's', preview: 'p', heading: 'h', body: 'b', cta_label: 'c' },
      linkPath: `/negotiation?id=${THREAD}`,
    },
  });

  const retried = await retryDelivery(base44, { ...failed });
  assert.equal(retried.status, 'sent');
  assert.equal(calls.length, 1);
  assert.equal(deliveryRows(db).length, 1, 'the retry reuses the same row');
  assert.equal(deliveryRows(db)[0].attempts, 2);

  const next = await sendMessageEmail(base44, message());
  assert.deepEqual(next, { status: 'skipped', reason: 'cooldown' });
  assert.equal(calls.length, 1, 'the retry started the cooldown');
});

// K. Missing thread ---------------------------------------------------------
test('K: a message without a valid thread sends no email', async () => {
  const { db, base44, calls } = setup();
  for (const threadId of [null, '', undefined]) {
    const result = await sendMessageEmail(base44, message({ threadId }));
    assert.deepEqual(result, { status: 'skipped', reason: 'no_thread' });
  }
  assert.equal(calls.length, 0);
  assert.equal(deliveryRows(db).length, 0);
});

test('K2: the cooldown itself fails closed without a thread or recipient', async () => {
  const { db } = setup();
  assert.equal(await messageCooldownActive(db.entities, { threadId: '', recipientId: R1 }), true);
  assert.equal(await messageCooldownActive(db.entities, { threadId: THREAD, recipientId: '' }), true);
});

// L. Existing security preserved -------------------------------------------
test('L: Stage 2 claim-token ownership still guards every write', async () => {
  const { db } = setup();
  const claim = await claimDelivery(db.entities, {
    dedupeKey: 'message_new:neg-1:user-1:stage2',
    userId: R1,
    recipientEmail: 'one@example.test',
    eventType: 'message_new',
    category: 'transactional_activity',
    language: 'en',
    relatedId: THREAD,
  });
  assert.equal(claim.claimed, true);
  assert.ok(claim.row.claim_token);

  db.rows('EmailDelivery')[0].claim_token = 'another-worker';
  assert.equal(await markDispatched(db.entities, claim.row), false);
  assert.equal(await finishSent(db.entities, claim.row), false);
  assert.equal(db.rows('EmailDelivery')[0].status, 'processing');
});

test('L2: the message handler still derives the recipient server-side and uses the cooldown', () => {
  const src = readFileSync(new URL('../base44/functions/sendMessage/entry.ts', import.meta.url), 'utf8');
  assert.ok(src.includes('resolveMessageRecipient('), 'recipient is derived from the stored thread');
  assert.ok(src.includes('to_user_id: recipientId'), 'the message stores the derived recipient');
  assert.ok(src.includes('sendMessageEmail(base44, {'), 'the email goes through the rolling cooldown');
  assert.ok(!src.includes('Math.floor(Date.now() / (30 * 60 * 1000))'), 'the clock-bucket throttle is gone');
  assert.ok(!/userId:\s*assertedRecipientId/.test(src));
});