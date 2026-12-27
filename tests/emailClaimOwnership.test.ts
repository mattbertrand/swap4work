// Stage 2: EmailDelivery claim-token ownership.
//
// Every test runs against an in-memory ledger and a mock provider. Nothing here
// touches a database, a backend function, a workflow or the email provider.
// Run with: node --test tests/
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  claimDelivery,
  markDispatched,
  finishSent,
  finishSkipped,
  finishRetryable,
  finishAmbiguous,
  recordProviderResult,
  recoverStaleClaims,
  retryDelivery,
  deliverTemplate,
  CLAIM_LEASE_MS,
} from '../base44/shared/email.ts';
import { fakeDb, fakeBase44, minutesFromNow } from './fakeLedger.ts';

const RECIPIENT = { id: 'user-1', email: 'member@example.test', language: 'en', email_prefs: {} };

function spec(overrides: Record<string, any> = {}) {
  return {
    dedupeKey: 'offer_accepted:neg-1',
    userId: RECIPIENT.id,
    recipientEmail: RECIPIENT.email,
    eventType: 'offer_accepted',
    category: 'transactional_activity',
    language: 'en',
    ...overrides,
  };
}

function rowOf(db: any, id: string) {
  return db.rows('EmailDelivery').find((r: any) => r.id === id);
}

async function claimedRow(db: any, overrides: Record<string, any> = {}) {
  const claim = await claimDelivery(db.entities, spec(overrides));
  assert.equal(claim.claimed, true);
  return claim.row;
}

// A. Normal ownership -------------------------------------------------------
test('A: a worker holding the current token updates its record', async () => {
  const db = fakeDb();
  const row = await claimedRow(db);
  assert.ok(row.claim_token, 'claim must return its token');
  assert.equal(row.send_state, 'claimed');
  assert.equal(row.attempts, 1);

  assert.equal(await markDispatched(db.entities, row), true);
  assert.equal(rowOf(db, row.id).send_state, 'dispatched');

  assert.equal(await finishSent(db.entities, row), true);
  const stored = rowOf(db, row.id);
  assert.equal(stored.status, 'sent');
  assert.equal(stored.outcome, 'delivered');
  assert.equal(stored.attempts, 1, 'attempts are set once, at claim time');
  assert.equal(stored.claim_token, undefined, 'the token is released on finish');
});

test('A2: each claim receives a fresh, unique token', async () => {
  const db = fakeDb();
  const first = await claimedRow(db);
  // Simulate the lease running out, then a second acquisition of the same row.
  rowOf(db, first.id).claim_expires_at = minutesFromNow(-1);
  const second = await claimDelivery(db.entities, spec());
  assert.equal(second.claimed, true);
  assert.notEqual(second.row.claim_token, first.claim_token);
  assert.equal(second.row.attempts, 2);
});

// B. Competing workers ------------------------------------------------------
test('B: of two workers racing for one record, only one becomes the owner', async () => {
  const db = fakeDb();
  db.seed('EmailDelivery', {
    dedupe_key: 'offer_accepted:neg-1',
    user_id: RECIPIENT.id,
    recipient_email: RECIPIENT.email,
    event_type: 'offer_accepted',
    category: 'transactional_activity',
    status: 'pending',
    send_state: 'none',
    attempts: 0,
    language: 'en',
  });

  const [a, b] = await Promise.all([
    claimDelivery(db.entities, spec()),
    claimDelivery(db.entities, spec()),
  ]);

  const winners = [a, b].filter((r) => r.claimed);
  const losers = [a, b].filter((r) => !r.claimed);
  assert.equal(winners.length, 1, 'exactly one claim wins');
  assert.equal(losers.length, 1);
  assert.equal(losers[0].reason, 'lost_claim');

  const rows = db.rows('EmailDelivery');
  assert.equal(rows.length, 1, 'no second row is created');
  assert.equal(rows[0].attempts, 1, 'the losing claim increments nothing');
  assert.equal(rows[0].claim_token, winners[0].row.claim_token);
});

// C. Expired lease ----------------------------------------------------------
test('C: a worker whose expired claim was taken over cannot modify the record', async () => {
  const db = fakeDb();
  const workerA = await claimedRow(db);

  // Worker A stalls past its lease; worker B takes the record over.
  rowOf(db, workerA.id).claim_expires_at = minutesFromNow(-1);
  const workerB = await claimDelivery(db.entities, spec());
  assert.equal(workerB.claimed, true);
  assert.notEqual(workerB.row.claim_token, workerA.claim_token);

  const before = { ...rowOf(db, workerA.id) };

  // A resumes and tries everything it could try.
  assert.equal(await markDispatched(db.entities, workerA), false);
  assert.equal(await finishSent(db.entities, workerA), false);
  assert.equal(await finishSkipped(db.entities, workerA, 'bounced'), false);
  assert.equal(await finishRetryable(db.entities, workerA, 'rate_limited', 'slow'), false);
  assert.equal(await finishAmbiguous(db.entities, workerA, new Error('timeout'), 'x'), false);

  assert.deepEqual(rowOf(db, workerA.id), before, 'B owns the record untouched');
  assert.equal(before.status, 'processing');
  assert.equal(before.send_state, 'claimed');
  assert.equal(before.claim_token, workerB.row.claim_token);
  assert.equal(before.attempts, 2);
});

// D. Token replacement ------------------------------------------------------
test('D: after the token is replaced, every write with the old token is rejected', async () => {
  const db = fakeDb();
  const row = await claimedRow(db);
  const stored = rowOf(db, row.id);
  stored.claim_token = 'replacement-token';
  const snapshot = { ...stored };

  assert.equal(await markDispatched(db.entities, row), false);
  assert.equal(await finishSent(db.entities, row), false);
  assert.equal(await finishSkipped(db.entities, row, 'spam'), false);
  assert.equal(await finishRetryable(db.entities, row, 'throttled', 'busy'), false);
  assert.equal(await finishAmbiguous(db.entities, row, new Error('x'), 'unknown'), false);
  assert.deepEqual(
    (await recordProviderResult(db.entities, row, { success: true })),
    { status: 'skipped', reason: 'lost_claim' }
  );

  assert.deepEqual(rowOf(db, row.id), snapshot, 'nothing was written');
});

test('D2: a write without a token is refused rather than treated as a wildcard', async () => {
  const db = fakeDb();
  const row = await claimedRow(db);
  const tokenless = { ...row, claim_token: undefined };
  assert.equal(await markDispatched(db.entities, tokenless), false);
  assert.equal(await finishSent(db.entities, tokenless), false);
  assert.equal(rowOf(db, row.id).status, 'processing');
});

// E. Late provider response -------------------------------------------------
test('E: a late provider response cannot overwrite a newer state', async () => {
  const db = fakeDb();
  let delivered: any = null;

  // The provider call takes so long that the row is recovered while it runs:
  // the worker's lease is gone and the row now belongs to an administrator.
  const { base44, calls } = fakeBase44(db, async () => {
    const live = db.rows('EmailDelivery')[0];
    live.status = 'held';
    live.outcome = 'ambiguous';
    live.hold_reason = 'stale_claim_after_send';
    delete live.claim_token;
    delete live.claim_expires_at;
    return { success: true };
  });

  delivered = await deliverTemplate(base44, {
    dedupeKey: 'offer_accepted:neg-1',
    userId: RECIPIENT.id,
    eventType: 'offer_accepted',
    templateName: 'Notification',
    variables: { subject: 'x' },
    recipient: RECIPIENT,
  });

  assert.equal(calls.length, 1);
  assert.deepEqual(delivered, { status: 'skipped', reason: 'lost_claim', delivery_id: db.rows('EmailDelivery')[0].id });

  const stored = db.rows('EmailDelivery')[0];
  assert.equal(stored.status, 'held', 'the newer state stands');
  assert.equal(stored.outcome, 'ambiguous');
  assert.equal(stored.hold_reason, 'stale_claim_after_send');
});

// F. Ownership lost before dispatch ----------------------------------------
test('F: losing ownership before dispatch means the provider is never called', async () => {
  const db = fakeDb();
  const { base44, calls } = fakeBase44(db);

  // Another worker takes the record over at the moment the dispatch marker is
  // attempted.
  db.hooks.beforeUpdateMany = (name: string, query: any, update: any) => {
    if (name === 'EmailDelivery' && update?.$set?.send_state === 'dispatched') {
      const live = db.rows('EmailDelivery').find((r: any) => r.id === query.id);
      live.claim_token = 'worker-b-token';
      live.claim_expires_at = minutesFromNow(5);
    }
  };

  const result = await deliverTemplate(base44, {
    dedupeKey: 'offer_accepted:neg-1',
    userId: RECIPIENT.id,
    eventType: 'offer_accepted',
    templateName: 'Notification',
    variables: { subject: 'x' },
    recipient: RECIPIENT,
  });

  assert.deepEqual(result, { status: 'skipped', reason: 'lost_claim' });
  assert.equal(calls.length, 0, 'SendEmail must not be invoked');
  const stored = db.rows('EmailDelivery')[0];
  assert.equal(stored.send_state, 'claimed', 'no dispatch marker was written');
  assert.equal(stored.claim_token, 'worker-b-token');
});

test('F2: an expired lease blocks dispatch even when the token still matches', async () => {
  const db = fakeDb();
  const row = await claimedRow(db);
  rowOf(db, row.id).claim_expires_at = minutesFromNow(-1);
  assert.equal(await markDispatched(db.entities, row), false);
  assert.equal(rowOf(db, row.id).send_state, 'claimed');
});

// G. Ambiguous provider outcome --------------------------------------------
test('G: an uncertain provider result is held and never retried automatically', async () => {
  const db = fakeDb();
  const { base44, calls } = fakeBase44(db, async () => {
    throw Object.assign(new Error('provider timeout'), { name: 'TimeoutError' });
  });

  const result = await deliverTemplate(base44, {
    dedupeKey: 'offer_accepted:neg-1',
    userId: RECIPIENT.id,
    eventType: 'offer_accepted',
    templateName: 'Notification',
    variables: { subject: 'x' },
    recipient: RECIPIENT,
  });

  assert.equal(result.status, 'held');
  assert.equal(result.reason, 'provider_outcome_unknown');
  const stored = db.rows('EmailDelivery')[0];
  assert.equal(stored.status, 'held');
  assert.equal(stored.outcome, 'ambiguous');
  assert.equal(stored.hold_reason, 'provider_outcome_unknown');
  assert.equal(stored.claim_token, undefined);

  // Not re-claimable, not retryable, and no second provider call.
  assert.deepEqual(
    await claimDelivery(db.entities, spec()),
    { claimed: false, reason: 'held' }
  );
  assert.deepEqual(
    await retryDelivery(base44, stored),
    { status: 'skipped', reason: 'not_retryable' }
  );
  assert.equal(calls.length, 1);
});

test('G2: a definite transient refusal is retryable, a definite refusal is not', async () => {
  const db = fakeDb();
  const row = await claimedRow(db);
  assert.equal(await markDispatched(db.entities, row), true);
  const retry = await recordProviderResult(db.entities, row, { success: false, reason: 'rate_limited' });
  assert.deepEqual(retry, { status: 'failed', reason: 'rate_limited' });
  assert.equal(rowOf(db, row.id).outcome, 'retryable');

  const db2 = fakeDb();
  const row2 = await claimedRow(db2);
  assert.equal(await markDispatched(db2.entities, row2), true);
  const permanent = await recordProviderResult(db2.entities, row2, { success: false, reason: 'bounced' });
  assert.deepEqual(permanent, { status: 'skipped', reason: 'bounced' });
  assert.equal(rowOf(db2, row2.id).outcome, 'permanent');
});

// H. Recovery race ----------------------------------------------------------
test('H: recovery leaves a record that was reclaimed by another worker alone', async () => {
  const db = fakeDb();
  const row = await claimedRow(db);
  const stored = rowOf(db, row.id);
  stored.claim_expires_at = minutesFromNow(-2); // stale, undispatched

  // Another worker reclaims the row between recovery's read and its write.
  db.hooks.beforeUpdateMany = (name: string, query: any, update: any) => {
    if (name === 'EmailDelivery' && update?.$set?.error_code === 'stale_claim') {
      const live = db.rows('EmailDelivery').find((r: any) => r.id === query.id);
      live.status = 'processing';
      live.send_state = 'claimed';
      live.claim_token = 'worker-b-token';
      live.claim_expires_at = minutesFromNow(5);
    }
  };

  const result = await recoverStaleClaims(db.entities);
  assert.deepEqual(result, { requeued: 0, held: 0 });

  const after = rowOf(db, row.id);
  assert.equal(after.status, 'processing');
  assert.equal(after.claim_token, 'worker-b-token');
  assert.equal(after.outcome, undefined);
  assert.equal(after.error_code, undefined);
});

test('H2: recovery requeues an undispatched stale claim and holds a dispatched one', async () => {
  const db = fakeDb();
  const unsent = await claimedRow(db);
  rowOf(db, unsent.id).claim_expires_at = minutesFromNow(-1);

  const dispatched = await claimedRow(db, { dedupeKey: 'offer_accepted:neg-2' });
  assert.equal(await markDispatched(db.entities, dispatched), true);
  rowOf(db, dispatched.id).claim_expires_at = minutesFromNow(-1);

  const result = await recoverStaleClaims(db.entities);
  assert.deepEqual(result, { requeued: 1, held: 1 });
  assert.equal(rowOf(db, unsent.id).status, 'failed');
  assert.equal(rowOf(db, unsent.id).outcome, 'retryable');
  assert.equal(rowOf(db, dispatched.id).status, 'held');
  assert.equal(rowOf(db, dispatched.id).hold_reason, 'stale_claim_after_send');
  assert.equal(rowOf(db, dispatched.id).claim_token, undefined);
});

test('H3: recovery never touches a live claim', async () => {
  const db = fakeDb();
  const live = await claimedRow(db);
  const before = { ...rowOf(db, live.id) };
  const result = await recoverStaleClaims(db.entities);
  assert.deepEqual(result, { requeued: 0, held: 0 });
  assert.deepEqual(rowOf(db, live.id), before);
});

// I. Zero-row update --------------------------------------------------------
test('I: a failed guarded update stops the worker before any further state change', async () => {
  const db = fakeDb();
  const row = await claimedRow(db);
  rowOf(db, row.id).claim_token = 'someone-else';

  // The dispatch marker matches nothing, so the caller must not continue.
  assert.equal(await markDispatched(db.entities, row), false);
  // Even a provider success arriving afterwards records nothing.
  assert.deepEqual(
    await recordProviderResult(db.entities, row, { success: true }),
    { status: 'skipped', reason: 'lost_claim' }
  );
  const stored = rowOf(db, row.id);
  assert.equal(stored.status, 'processing');
  assert.equal(stored.send_state, 'claimed');
  assert.equal(stored.outcome, undefined);
});

test('I2: retrying a row someone else now owns writes nothing', async () => {
  const db = fakeDb();
  db.seed('User', { id: 'user-1', email: 'member@example.test', email_prefs: { activity: false } });
  const row = db.seed('EmailDelivery', {
    dedupe_key: 'offer_accepted:neg-9',
    user_id: 'user-1',
    recipient_email: 'member@example.test',
    event_type: 'offer_accepted',
    category: 'transactional_activity',
    status: 'processing',
    send_state: 'claimed',
    claim_token: 'worker-b-token',
    claim_expires_at: minutesFromNow(5),
    attempts: 2,
    language: 'en',
    payload: { copy: { subject: 's', preview: 'p', heading: 'h', body: 'b', cta_label: 'c' }, linkPath: '/x' },
  });
  const stale = { ...row, status: 'failed', outcome: 'retryable', claim_token: undefined };
  const { base44, calls } = fakeBase44(db);

  const result = await retryDelivery(base44, stale);
  assert.deepEqual(result, { status: 'skipped', reason: 'preference' });

  const after = rowOf(db, row.id);
  assert.equal(after.status, 'processing', 'the newer owner keeps its state');
  assert.equal(after.claim_token, 'worker-b-token');
  assert.equal(calls.length, 0);
});

// Ownership across a real delivery ------------------------------------------
test('delivery keeps one token from claim to finish', async () => {
  const db = fakeDb();
  const { base44, calls } = fakeBase44(db, async () => ({ success: true }));

  const result = await deliverTemplate(base44, {
    dedupeKey: 'work_completed:agr-1',
    userId: RECIPIENT.id,
    eventType: 'work_completed',
    templateName: 'Notification',
    variables: { subject: 'x' },
    recipient: RECIPIENT,
  });

  assert.equal(result.status, 'sent');
  assert.equal(calls.length, 1);
  const stored = db.rows('EmailDelivery')[0];
  assert.equal(stored.status, 'sent');
  assert.equal(stored.attempts, 1);
  assert.equal(stored.claim_token, undefined);
  assert.ok(Date.parse(stored.claim_expires_at) > Date.now() - CLAIM_LEASE_MS * 2 || stored.claim_expires_at === undefined);
});