// Isolated tests for Stage 4E: withdrawing an unstarted agreement, and removing
// a finished agreement from one member's own list.
//
// Synthetic users, agreements, negotiations and listings in an in-memory entity
// API only: no database, no backend function, no email provider. Run with:
// node --test tests/
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { fakeDb } from './fakeLedger.ts';
import {
  withdrawAgreementProposal,
  hideAgreementFromList,
  inspectItemReservation,
  releaseItemReservation
} from '../base44/shared/agreementLifecycle.ts';

const ALICE = 'user-alice'; // listing owner / agreement offerer
const BOB = 'user-bob';     // requester / agreement worker
const CAROL = 'user-carol'; // unrelated member

const ALICE_ROW = { id: ALICE, full_name: 'Alice Rivera', display_name: 'Alice R.', language: 'en' };
const BOB_ROW = { id: BOB, full_name: 'Bob Chen', display_name: 'Bob C.', language: 'en' };

function setup() {
  const db = fakeDb();
  const failOn: { entity: string | null } = { entity: null };
  db.hooks.beforeUpdateMany = (name: string) => {
    if (failOn.entity === name) throw new Error(`synthetic ${name} failure`);
  };

  db.seed('User', ALICE_ROW);
  db.seed('User', BOB_ROW);

  const entities = {
    Agreement: db.entity('Agreement'),
    Negotiation: db.entity('Negotiation'),
    Item: db.entity('Item'),
    CancellationRequest: db.entity('CancellationRequest'),
    Message: db.entity('Message'),
    Notification: db.entity('Notification'),
    User: db.entity('User')
  };

  return { db, entities, failOn };
}

function seedExchange(db: any, overrides: any = {}) {
  const agreement = db.seed('Agreement', {
    id: 'agr-1',
    item_id: 'item-1',
    item_title: 'Lawn mower',
    offerer_id: ALICE,
    worker_id: BOB,
    agreed_hours: 5,
    status: 'proposed',
    hours_logged: 0,
    history: [],
    ...(overrides.agreement || {})
  });
  const negotiation = db.seed('Negotiation', {
    id: 'neg-1',
    item_id: 'item-1',
    item_title: 'Lawn mower',
    offerer_id: ALICE,
    bidder_id: BOB,
    initial_offer_hours: 5,
    status: 'accepted',
    ...(overrides.negotiation || {})
  });
  const item = db.seed('Item', {
    id: 'item-1',
    title: 'Lawn mower',
    offerer_id: ALICE,
    status: 'active',
    is_reserved: false,
    ...(overrides.item || {})
  });
  return { agreement, negotiation, item };
}

const withdraw = (entities: any, user: any, negotiationId = 'neg-1', agreementId = 'agr-1') =>
  withdrawAgreementProposal(entities, user, { negotiationId, agreementId });

const source = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');

function srcFiles(dir: string, out: string[] = []) {
  for (const entry of readdirSync(new URL(`../${dir}/`, import.meta.url), { withFileTypes: true })) {
    const rel = `${dir}/${entry.name}`;
    if (entry.isDirectory()) srcFiles(rel, out);
    else if (/\.(jsx|js)$/.test(entry.name)) out.push(rel);
  }
  return out;
}

// A. The worker withdraws an agreement that has not started
test('A: the worker withdraws an unstarted agreement', async () => {
  const { db, entities } = setup();
  seedExchange(db);

  const outcome = await withdraw(entities, BOB_ROW);

  assert.equal(outcome.error, undefined);
  assert.equal(outcome.result.success, true);
  assert.equal(outcome.result.status, 'cancelled');
  assert.equal(outcome.result.already_withdrawn, false);

  const agreement = db.rows('Agreement')[0];
  assert.equal(agreement.status, 'cancelled');
  assert.equal(agreement.history.length, 1);
  assert.equal(agreement.history[0].action, 'agreement_withdrawn');
  assert.equal(agreement.history[0].actor_id, BOB);

  assert.equal(db.rows('Negotiation')[0].status, 'declined');
});

// B. The offerer can withdraw it too
test('B: the offerer can withdraw the same agreement', async () => {
  const { db, entities } = setup();
  seedExchange(db);

  const outcome = await withdraw(entities, ALICE_ROW);

  assert.equal(outcome.error, undefined);
  assert.equal(db.rows('Agreement')[0].status, 'cancelled');
  assert.equal(db.rows('Agreement')[0].history[0].actor_id, ALICE);
});

// C. A member outside the exchange is refused and nothing changes
test('C: an unrelated member cannot withdraw it', async () => {
  const { db, entities } = setup();
  seedExchange(db);

  const outcome = await withdraw(entities, { id: CAROL, full_name: 'Carol Diaz' });

  assert.equal(outcome.status, 403);
  assert.equal(db.rows('Agreement')[0].status, 'proposed');
  assert.equal(db.rows('Negotiation')[0].status, 'accepted');
  assert.equal(db.rows('Notification').length, 0);
  assert.equal(db.rows('Message').length, 0);
});

// D. A negotiation and an agreement from different exchanges cannot be paired
test('D: a client cannot pair its own negotiation with someone else\'s agreement', async () => {
  const { db, entities } = setup();
  seedExchange(db);
  // Carol's own agreement for a different listing, same offerer/worker fields swapped
  db.seed('Agreement', {
    id: 'agr-other',
    item_id: 'item-2',
    item_title: 'Bicycle',
    offerer_id: CAROL,
    worker_id: BOB,
    agreed_hours: 3,
    status: 'proposed',
    history: []
  });

  const outcome = await withdraw(entities, BOB_ROW, 'neg-1', 'agr-other');

  assert.equal(outcome.status, 409);
  assert.equal(db.rows('Agreement').find((a: any) => a.id === 'agr-other').status, 'proposed');
  assert.equal(db.rows('Agreement').find((a: any) => a.id === 'agr-1').status, 'proposed');
});

// E. An agreement that already started goes through the cancellation request
test('E: a started agreement cannot be withdrawn', async () => {
  const { db, entities } = setup();
  seedExchange(db, { agreement: { status: 'locked', is_locked: true } });

  const outcome = await withdraw(entities, BOB_ROW);

  assert.equal(outcome.status, 409);
  assert.match(outcome.error, /cancellation request/i);
  assert.equal(db.rows('Agreement')[0].status, 'locked');
  assert.equal(db.rows('Negotiation')[0].status, 'accepted');
});

// F. A completed agreement cannot be withdrawn
test('F: a completed agreement cannot be withdrawn', async () => {
  const { db, entities } = setup();
  seedExchange(db, { agreement: { status: 'completed' } });

  const outcome = await withdraw(entities, BOB_ROW);

  assert.equal(outcome.status, 409);
  assert.equal(db.rows('Agreement')[0].status, 'completed');
});

// G. A disputed agreement cannot be withdrawn
test('G: a disputed agreement cannot be withdrawn', async () => {
  const { db, entities } = setup();
  seedExchange(db, { agreement: { status: 'disputed' } });

  const outcome = await withdraw(entities, BOB_ROW);

  assert.equal(outcome.status, 409);
  assert.equal(db.rows('Agreement')[0].status, 'disputed');
});

// H. A pending cancellation request must be answered first
test('H: a pending cancellation request blocks withdrawal', async () => {
  const { db, entities } = setup();
  seedExchange(db);
  db.seed('CancellationRequest', {
    id: 'cr-1', agreement_id: 'agr-1', requested_by: ALICE, status: 'pending'
  });

  const outcome = await withdraw(entities, BOB_ROW);

  assert.equal(outcome.status, 409);
  assert.match(outcome.error, /cancellation request is pending/i);
  assert.equal(db.rows('Agreement')[0].status, 'proposed');
  assert.equal(db.rows('CancellationRequest')[0].status, 'pending');
});

// I. Only this agreement's own reservation is released
test('I: the listing reserved for this agreement is released', async () => {
  const { db, entities } = setup();
  seedExchange(db, { item: { is_reserved: true, reserved_for_agreement_id: 'agr-1', status: 'locked' } });

  const outcome = await withdraw(entities, BOB_ROW);

  assert.equal(outcome.error, undefined);
  assert.equal(outcome.result.item_released, true);
  const item = db.rows('Item')[0];
  assert.equal(item.is_reserved, false);
  assert.equal(item.reserved_for_agreement_id, null);
  assert.equal(item.status, 'active');
});

// J. A reservation held by another agreement is never overwritten
test('J: a reservation held by another agreement is left alone', async () => {
  const { db, entities } = setup();
  seedExchange(db, { item: { is_reserved: true, reserved_for_agreement_id: 'agr-other', status: 'locked' } });

  const inspection = await inspectItemReservation(entities, { id: 'agr-1', item_id: 'item-1' });
  assert.equal(inspection.conflict, true);

  const release = await releaseItemReservation(entities, { id: 'agr-1', item_id: 'item-1' });
  assert.equal(release.released, false);

  const item = db.rows('Item')[0];
  assert.equal(item.is_reserved, true);
  assert.equal(item.reserved_for_agreement_id, 'agr-other');
});

// K. A second withdrawal changes nothing and sends no second message
test('K: withdrawing twice is idempotent', async () => {
  const { db, entities } = setup();
  seedExchange(db);

  await withdraw(entities, BOB_ROW);
  const notificationsAfterFirst = db.rows('Notification').length;
  const messagesAfterFirst = db.rows('Message').length;

  const second = await withdraw(entities, BOB_ROW);

  assert.equal(second.error, undefined);
  assert.equal(second.result.already_withdrawn, true);
  assert.equal(db.rows('Notification').length, notificationsAfterFirst);
  assert.equal(db.rows('Message').length, messagesAfterFirst);
});

// L. The other member is told, from stored records only
test('L: the other member gets one notification and one system message', async () => {
  const { db, entities } = setup();
  seedExchange(db);

  await withdraw(entities, BOB_ROW);

  const notifications = db.rows('Notification');
  assert.equal(notifications.length, 1);
  assert.equal(notifications[0].user_id, ALICE);
  assert.equal(notifications[0].from_user_id, BOB);
  assert.equal(notifications[0].i18n_key, 'agreement_cancelled');

  const messages = db.rows('Message');
  assert.equal(messages.length, 1);
  assert.equal(messages[0].to_user_id, ALICE);
  assert.equal(messages[0].message_type, 'system');
  assert.equal(messages[0].negotiation_id, 'neg-1');
});

// M. A partial failure leaves a retryable state and the retry completes it
test('M: a failed negotiation write can be retried without duplicating anything', async () => {
  const { db, entities, failOn } = setup();
  seedExchange(db);

  failOn.entity = 'Negotiation';
  const first = await withdraw(entities, BOB_ROW);
  assert.equal(first.status, 409);
  assert.equal(db.rows('Agreement')[0].status, 'cancelled');
  assert.equal(db.rows('Negotiation')[0].status, 'accepted');
  assert.equal(db.rows('Notification').length, 0);

  failOn.entity = null;
  const retry = await withdraw(entities, BOB_ROW);

  assert.equal(retry.error, undefined);
  assert.equal(db.rows('Negotiation')[0].status, 'declined');
  assert.equal(db.rows('Notification').length, 1);
  assert.equal(db.rows('Message').length, 1);
});

// N. Removing a finished agreement hides it for that member only
test('N: a completed agreement is removed from the caller\'s list only', async () => {
  const { db, entities } = setup();
  seedExchange(db, { agreement: { status: 'completed' } });

  const outcome = await hideAgreementFromList(entities, BOB_ROW, 'agr-1');

  assert.equal(outcome.error, undefined);
  const agreement = db.rows('Agreement')[0];
  assert.deepEqual(agreement.hidden_for, [BOB]);
  assert.equal(agreement.status, 'completed');
  assert.equal(agreement.offerer_id, ALICE);
});

// O. A live agreement cannot be removed from a list
test('O: a live agreement cannot be hidden', async () => {
  const { db, entities } = setup();
  seedExchange(db, { agreement: { status: 'locked', is_locked: true } });

  const outcome = await hideAgreementFromList(entities, BOB_ROW, 'agr-1');

  assert.equal(outcome.status, 409);
  assert.equal(db.rows('Agreement')[0].hidden_for, undefined);
});

// P. Someone outside the agreement cannot hide it
test('P: an unrelated member cannot hide the agreement', async () => {
  const { db, entities } = setup();
  seedExchange(db, { agreement: { status: 'completed' } });

  const outcome = await hideAgreementFromList(entities, { id: CAROL, full_name: 'Carol Diaz' }, 'agr-1');

  assert.equal(outcome.status, 403);
  assert.equal(db.rows('Agreement')[0].hidden_for, undefined);
});

// Q. Both members hiding the same agreement keep their own entry
test('Q: both members can hide the same agreement independently', async () => {
  const { db, entities } = setup();
  seedExchange(db, { agreement: { status: 'completed' } });

  await hideAgreementFromList(entities, BOB_ROW, 'agr-1');
  await hideAgreementFromList(entities, ALICE_ROW, 'agr-1');
  const again = await hideAgreementFromList(entities, BOB_ROW, 'agr-1');

  assert.equal(again.error, undefined);
  assert.deepEqual(db.rows('Agreement')[0].hidden_for, [BOB, ALICE]);
});

// R. No frontend path writes or deletes these records any more
test('R: the frontend only names the records it acts on', async () => {
  const negotiation = source('../src/pages/Negotiation.jsx');
  assert.ok(!/entities\.Agreement\.update\(/.test(negotiation), 'Negotiation.jsx must not update an agreement');
  assert.ok(/withdrawAgreementProposal/.test(negotiation), 'Negotiation.jsx must use the withdrawal function');

  const myAgreements = source('../src/pages/MyAgreements.jsx');
  assert.ok(!/entities\.Agreement\.delete\(/.test(myAgreements), 'MyAgreements.jsx must not delete agreements');
  assert.ok(!/entities\.Negotiation\.delete\(/.test(myAgreements), 'MyAgreements.jsx must not delete negotiations');
  assert.ok(/hideFromMyAgreements/.test(myAgreements), 'MyAgreements.jsx must use the hide function');
  assert.ok(/action: 'decline'/.test(myAgreements), 'MyAgreements.jsx must cancel a negotiation through the server');

  const files = srcFiles('src');
  for (const file of files) {
    const text = source(`../${file}`);
    assert.ok(!/entities\.Agreement\.delete\(/.test(text), `${file} must not delete an agreement`);
  }
});

// S. Cancellation history is protected at the record level too
test('S: only an admin can delete an agreement or a negotiation', () => {
  const agreement = JSON.parse(source('../base44/entities/Agreement.jsonc'));
  assert.deepEqual(agreement.rls.delete, { user_condition: { role: 'admin' } });
  assert.ok(agreement.properties.hidden_for, 'Agreement carries the per-member hidden list');

  const negotiation = JSON.parse(source('../base44/entities/Negotiation.jsonc'));
  assert.deepEqual(negotiation.rls.delete, { user_condition: { role: 'admin' } });
  // Participants still read and update their own negotiations.
  assert.ok(negotiation.rls.read.$or, 'negotiation read rules stay participant-scoped');
  assert.ok(negotiation.rls.update.$or, 'negotiation update rules stay participant-scoped');
});

// T. Approving a cancellation never releases someone else's reservation
test('T: approval checks the reservation before it writes anything', async () => {
  const { db, entities } = setup();
  seedExchange(db, {
    agreement: { status: 'locked', is_locked: true },
    item: { is_reserved: true, reserved_for_agreement_id: 'agr-other', status: 'locked' }
  });

  const inspection = await inspectItemReservation(entities, { id: 'agr-1', item_id: 'item-1' });
  assert.equal(inspection.reserved, true);
  assert.equal(inspection.conflict, true);

  const approve = source('../base44/functions/approveAgreementCancellation/entry.ts');
  assert.ok(/inspectItemReservation/.test(approve), 'approval must inspect the reservation');
  assert.ok(/reservation\.conflict/.test(approve), 'approval must refuse a foreign reservation');
  assert.ok(!/db\.Item\.update\(/.test(approve), 'approval must not write the listing directly');
  assert.ok(/releaseItemReservation/.test(approve), 'approval must release through the guarded helper');
});

// U. Withdrawal is an in-app event: no cancellation email, no cancellation request
test('U: withdrawing sends no email and creates no cancellation request', async () => {
  const { db, entities } = setup();
  seedExchange(db);

  await withdraw(entities, BOB_ROW);

  assert.equal(db.rows('CancellationRequest').length, 0);

  const lifecycle = source('../base44/shared/agreementLifecycle.ts');
  assert.ok(!/email\.ts/.test(lifecycle), 'the withdrawal path must not import the email module');
  assert.ok(!/sendEventEmail/.test(lifecycle), 'the withdrawal path must not send email');

  const entry = source('../base44/functions/withdrawAgreementProposal/entry.ts');
  assert.ok(!/sendEventEmail/.test(entry), 'the endpoint must not send email');
});