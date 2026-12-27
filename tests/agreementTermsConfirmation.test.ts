// Isolated tests for the server-authorized agreement terms confirmation.
//
// Synthetic users, records and an in-memory entity API only: no database, no
// backend function, no email provider. Run with: node --test tests/
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fakeDb } from './fakeLedger.ts';
import { confirmAgreementTerms } from '../base44/shared/agreementConfirmation.ts';

const ALICE = 'user-alice'; // listing owner / agreement offerer
const BOB = 'user-bob';     // requester / agreement worker
const CAROL = 'user-carol'; // unrelated member
const DAVE = 'user-dave';   // participant of another negotiation

function setup() {
  const db = fakeDb();
  const counts = { item: 0, negotiationConverted: 0, locks: 0 };
  const failOn: { entity: string | null } = { entity: null };

  db.hooks.beforeUpdateMany = (name, _query, update) => {
    if (failOn.entity === name) throw new Error(`synthetic ${name} failure`);
    if (name === 'Item') counts.item += 1;
    if (name === 'Negotiation' && update?.$set?.status === 'converted') counts.negotiationConverted += 1;
    if (name === 'Agreement' && update?.$set?.status === 'locked') counts.locks += 1;
  };

  const entities = {
    Agreement: db.entity('Agreement'),
    Negotiation: db.entity('Negotiation'),
    Item: db.entity('Item'),
    AgreementTermsConfirmation: db.entity('AgreementTermsConfirmation'),
    Notification: db.entity('Notification'),
    ItemWaitlist: db.entity('ItemWaitlist'),
  };

  db.seed('Item', {
    id: 'item-1', title: 'Lawn mower', offerer_id: ALICE, status: 'active', listing_type: 'item'
  });
  db.seed('Negotiation', {
    id: 'neg-1', item_id: 'item-1', item_title: 'Lawn mower',
    offerer_id: ALICE, bidder_id: BOB, status: 'accepted',
    agreed_hours: 5, initial_offer_hours: 5
  });
  db.seed('ItemWaitlist', { id: 'wl-1', item_id: 'item-1', user_id: CAROL, notified: false });

  return { db, entities, counts, failOn };
}

function seedAgreement(db: any, data: any) {
  return db.seed('Agreement', {
    id: 'agr-1',
    item_id: 'item-1',
    item_title: 'Lawn mower',
    offerer_id: ALICE,
    worker_id: BOB,
    agreed_hours: 5,
    status: 'proposed',
    offerer_agreed: false,
    worker_agreed: false,
    ...data
  });
}

function seedConfirmation(db: any, userId: string, role: string) {
  return db.seed('AgreementTermsConfirmation', {
    agreement_id: 'agr-1',
    user_id: userId,
    role,
    confirmed_date: new Date().toISOString()
  });
}

const source = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');

// A. Valid first participant confirmation
test('A: a valid first confirmation leaves the agreement proposed', async () => {
  const { db, entities, counts } = setup();

  const res = await confirmAgreementTerms(entities, { userId: ALICE, negotiationId: 'neg-1' });

  assert.equal(res.ok, true);
  assert.equal(res.both_confirmed, false);
  assert.equal(res.locked, false);
  assert.equal(res.role, 'offerer');

  const agreements = db.rows('Agreement');
  assert.equal(agreements.length, 1);
  assert.equal(agreements[0].status, 'proposed');
  assert.equal(agreements[0].offerer_agreed, true);
  assert.equal(agreements[0].worker_agreed, false);
  assert.ok(!agreements[0].is_locked);

  const confirmations = db.rows('AgreementTermsConfirmation');
  assert.equal(confirmations.length, 1);
  assert.equal(confirmations[0].user_id, ALICE);
  assert.equal(confirmations[0].role, 'offerer');

  assert.equal(counts.locks, 0);
  assert.notEqual(db.rows('Item')[0].is_reserved, true);
  assert.equal(db.rows('Negotiation')[0].status, 'accepted');
});

// B. Valid second participant confirmation
test('B: the second confirmation locks, reserves the listing and converts the negotiation', async () => {
  const { db, entities, counts } = setup();

  await confirmAgreementTerms(entities, { userId: ALICE, negotiationId: 'neg-1' });
  const res = await confirmAgreementTerms(entities, { userId: BOB, negotiationId: 'neg-1' });

  assert.equal(res.ok, true);
  assert.equal(res.both_confirmed, true);
  assert.equal(res.locked, true);
  assert.equal(res.already_locked, false);
  assert.equal(res.partial, false);

  const agreement = db.rows('Agreement')[0];
  assert.equal(agreement.status, 'locked');
  assert.equal(agreement.is_locked, true);
  assert.ok(agreement.start_date);
  assert.equal(agreement.offerer_agreed, true);
  assert.equal(agreement.worker_agreed, true);
  assert.equal(agreement.history.at(-1).action, 'agreement_locked');

  const item = db.rows('Item')[0];
  assert.equal(item.is_reserved, true);
  assert.equal(item.reserved_for_agreement_id, agreement.id);
  assert.equal(item.status, 'locked');

  assert.equal(db.rows('Negotiation')[0].status, 'converted');
  assert.equal(db.rows('ItemWaitlist')[0].notified, true);
  assert.equal(db.rows('Notification').length, 1);
  assert.equal(db.rows('Notification')[0].user_id, CAROL);

  assert.equal(counts.item, 1);
  assert.equal(counts.negotiationConverted, 1);
});

// C. Offer acceptance preserves the existing confirmation semantics
test('C: offer acceptance is the accepting party\'s confirmation', async () => {
  const accept = source('../base44/functions/respondToNegotiation/entry.ts');
  assert.ok(accept.includes('db.AgreementTermsConfirmation.create('));
  assert.ok(
    accept.indexOf('AgreementTermsConfirmation.create(') > accept.indexOf("status: 'accepted'"),
    'the accepting party\'s confirmation is recorded on acceptance'
  );

  // Runtime: an agreement whose offerer accepted (flag + ledger row) needs only
  // the worker's confirmation to lock.
  const { db, entities } = setup();
  seedAgreement(db, { offerer_agreed: true });
  seedConfirmation(db, ALICE, 'offerer');

  const res = await confirmAgreementTerms(entities, { userId: BOB, agreementId: 'agr-1' });
  assert.equal(res.both_confirmed, true);
  assert.equal(db.rows('Agreement')[0].status, 'locked');
  assert.equal(db.rows('AgreementTermsConfirmation').length, 2);
});

// D. Nonparticipant cannot confirm
test('D: a nonparticipant is rejected and writes nothing', async () => {
  const { db, entities } = setup();
  seedAgreement(db, {});

  const viaNegotiation = await confirmAgreementTerms(entities, { userId: CAROL, negotiationId: 'neg-1' });
  assert.equal(viaNegotiation.ok, false);
  assert.equal(viaNegotiation.httpStatus, 403);

  const viaAgreement = await confirmAgreementTerms(entities, { userId: CAROL, agreementId: 'agr-1' });
  assert.equal(viaAgreement.ok, false);
  assert.equal(viaAgreement.httpStatus, 403);

  assert.equal(db.rows('AgreementTermsConfirmation').length, 0);
  assert.equal(db.rows('Agreement')[0].offerer_agreed, false);
  assert.equal(db.rows('Agreement')[0].worker_agreed, false);
});

// E. Participant cannot confirm on behalf of the other participant
test('E: a participant cannot confirm the other side', async () => {
  const { db, entities } = setup();

  const res = await confirmAgreementTerms(entities, {
    userId: BOB,
    negotiationId: 'neg-1',
    // Junk a malicious client might send — every one of these is ignored.
    user_id: ALICE,
    role: 'offerer',
    field: 'offerer_agreed',
    confirmed_user_id: ALICE
  });

  assert.equal(res.role, 'worker');
  assert.equal(res.both_confirmed, false);

  const confirmations = db.rows('AgreementTermsConfirmation');
  assert.equal(confirmations.length, 1);
  assert.equal(confirmations[0].user_id, BOB);
  assert.equal(confirmations[0].role, 'worker');

  const agreement = db.rows('Agreement')[0];
  assert.equal(agreement.worker_agreed, true);
  assert.notEqual(agreement.offerer_agreed, true);
});

// F. Client-supplied role or user id manipulation is rejected
test('F: manipulated identity, role or target is rejected', async () => {
  const { db, entities } = setup();
  db.seed('Item', { id: 'item-2', title: 'Ladder', offerer_id: ALICE, status: 'active' });
  db.seed('Agreement', {
    id: 'agr-other', item_id: 'item-2', offerer_id: ALICE, worker_id: CAROL, status: 'proposed'
  });
  db.seed('Negotiation', {
    id: 'neg-other', item_id: 'item-2', offerer_id: CAROL, bidder_id: DAVE, status: 'accepted'
  });

  // Naming someone else's agreement
  const otherAgreement = await confirmAgreementTerms(entities, {
    userId: BOB, agreementId: 'agr-other', role: 'offerer'
  });
  assert.equal(otherAgreement.ok, false);
  assert.equal(otherAgreement.httpStatus, 403);

  // Naming someone else's negotiation
  const otherNegotiation = await confirmAgreementTerms(entities, {
    userId: BOB, negotiationId: 'neg-other', role: 'offerer'
  });
  assert.equal(otherNegotiation.ok, false);
  assert.equal(otherNegotiation.httpStatus, 403);

  assert.equal(db.rows('AgreementTermsConfirmation').length, 0);

  // The handler never reads a supplied identity, role or field name.
  const handler = source('../base44/functions/confirmAgreementTerms/entry.ts');
  assert.equal(/body\.user_id/.test(handler), false);
  assert.equal(/body\.role/.test(handler), false);
  assert.equal(/body\.field/.test(handler), false);
  assert.equal(/offerer_agreed|worker_agreed/.test(handler), false);
  assert.ok(handler.includes('userId: user.id'));
});

// G. Cancelled or otherwise ineligible agreement cannot be confirmed
test('G: a cancelled or disputed agreement cannot be confirmed', async () => {
  for (const status of ['cancelled', 'cancelled_mutual', 'disputed']) {
    const { db, entities } = setup();
    seedAgreement(db, { status });

    const res = await confirmAgreementTerms(entities, { userId: BOB, agreementId: 'agr-1' });
    assert.equal(res.ok, false, `${status} must be rejected`);
    assert.equal(res.httpStatus, 400);
    assert.equal(db.rows('AgreementTermsConfirmation').length, 0);
    assert.equal(db.rows('Agreement')[0].status, status);
  }
});

// H. Repeated confirmation is idempotent
test('H: repeating the same confirmation changes nothing', async () => {
  const { db, entities, counts } = setup();

  const first = await confirmAgreementTerms(entities, { userId: ALICE, negotiationId: 'neg-1' });
  const second = await confirmAgreementTerms(entities, { userId: ALICE, negotiationId: 'neg-1' });

  assert.deepEqual(
    { both: second.both_confirmed, role: second.role, locked: second.locked },
    { both: first.both_confirmed, role: first.role, locked: first.locked }
  );
  assert.equal(db.rows('AgreementTermsConfirmation').length, 1);
  assert.equal(db.rows('Agreement').length, 1);
  assert.equal(counts.locks, 0);
});

// I. Agreement cannot lock with only one confirmation
test('I: one confirmation never locks', async () => {
  const { db, entities, counts } = setup();

  await confirmAgreementTerms(entities, { userId: BOB, negotiationId: 'neg-1' });

  assert.equal(db.rows('Agreement')[0].status, 'proposed');
  assert.equal(counts.locks, 0);
  assert.equal(counts.item, 0);
  assert.equal(db.rows('Negotiation')[0].status, 'accepted');
});

// J. Agreement locks only when both confirmations are true
test('J: forged display flags cannot satisfy the lock condition', async () => {
  const { db, entities, counts } = setup();
  // A client set both mirrors directly, but no server-side confirmation exists.
  seedAgreement(db, { offerer_agreed: true, worker_agreed: true });

  const res = await confirmAgreementTerms(entities, { userId: ALICE, agreementId: 'agr-1' });

  assert.equal(res.both_confirmed, false);
  assert.equal(db.rows('Agreement')[0].status, 'proposed');
  assert.equal(counts.locks, 0);
  assert.equal(db.rows('AgreementTermsConfirmation').length, 1);
});

// J2. A status set directly on the record cannot reserve the listing
test('J2: a forged locked status cannot drive the listing side effects', async () => {
  const { db, entities, counts } = setup();
  seedAgreement(db, { status: 'locked', is_locked: true }); // no confirmations exist

  const res = await confirmAgreementTerms(entities, { userId: ALICE, agreementId: 'agr-1' });

  assert.equal(res.ok, false);
  assert.equal(res.httpStatus, 400);
  assert.equal(counts.item, 0);
  assert.notEqual(db.rows('Item')[0].is_reserved, true);
});

// K. Repeated second confirmation does not repeat Item reservation
test('K: the listing is reserved once', async () => {
  const { db, entities, counts } = setup();

  await confirmAgreementTerms(entities, { userId: ALICE, negotiationId: 'neg-1' });
  await confirmAgreementTerms(entities, { userId: BOB, negotiationId: 'neg-1' });
  const before = db.rows('Item')[0];
  const repeat = await confirmAgreementTerms(entities, { userId: BOB, negotiationId: 'neg-1' });

  assert.equal(repeat.ok, true);
  assert.equal(repeat.already_locked, true);
  assert.equal(counts.item, 1);
  assert.deepEqual(db.rows('Item')[0], before);
});

// L. Repeated second confirmation does not repeat Negotiation conversion
test('L: the negotiation is converted once', async () => {
  const { db, entities, counts } = setup();

  await confirmAgreementTerms(entities, { userId: ALICE, negotiationId: 'neg-1' });
  await confirmAgreementTerms(entities, { userId: BOB, negotiationId: 'neg-1' });
  const repeat = await confirmAgreementTerms(entities, { userId: BOB, negotiationId: 'neg-1' });

  assert.equal(repeat.negotiation_converted, true);
  assert.equal(counts.negotiationConverted, 1);
  assert.equal(db.rows('Negotiation')[0].status, 'converted');
  // Waitlist members are never told twice.
  assert.equal(db.rows('Notification').length, 1);
});

// M. Agreement update failure is handled safely
test('M: a failed lock reports failure and a retry completes it', async () => {
  const { db, entities, failOn } = setup();
  await confirmAgreementTerms(entities, { userId: ALICE, negotiationId: 'neg-1' });

  failOn.entity = 'Agreement';
  const failed = await confirmAgreementTerms(entities, { userId: BOB, negotiationId: 'neg-1' });

  assert.equal(failed.ok, false);
  assert.equal(failed.httpStatus, 503);
  assert.equal(db.rows('Agreement')[0].status, 'proposed', 'never falsely reported as locked');
  assert.notEqual(db.rows('Item')[0].is_reserved, true);
  assert.equal(db.rows('Negotiation')[0].status, 'accepted');
  // The confirmation itself is recorded, so the retry only finishes the lock.
  assert.equal(db.rows('AgreementTermsConfirmation').length, 2);

  failOn.entity = null;
  const retry = await confirmAgreementTerms(entities, { userId: BOB, negotiationId: 'neg-1' });
  assert.equal(retry.ok, true);
  assert.equal(retry.locked, true);
  assert.equal(db.rows('Agreement')[0].status, 'locked');
  assert.equal(db.rows('Item')[0].is_reserved, true);
});

// N. Item update failure is handled safely
test('N: a failed listing reservation is reported and repaired later', async () => {
  const { db, entities, failOn } = setup();
  await confirmAgreementTerms(entities, { userId: ALICE, negotiationId: 'neg-1' });

  failOn.entity = 'Item';
  const res = await confirmAgreementTerms(entities, { userId: BOB, negotiationId: 'neg-1' });

  assert.equal(res.ok, true);
  assert.equal(res.locked, true);
  assert.equal(res.item_reserved, false);
  assert.equal(res.partial, true);
  assert.equal(db.rows('Agreement')[0].status, 'locked');

  failOn.entity = null;
  const repair = await confirmAgreementTerms(entities, { userId: BOB, negotiationId: 'neg-1' });
  assert.equal(repair.already_locked, true);
  assert.equal(repair.item_reserved, true);
  assert.equal(repair.partial, false);
  assert.equal(db.rows('Item')[0].reserved_for_agreement_id, db.rows('Agreement')[0].id);
});

// O. Negotiation update failure is handled safely
test('O: a failed negotiation conversion is reported and repaired later', async () => {
  const { db, entities, failOn } = setup();
  await confirmAgreementTerms(entities, { userId: ALICE, negotiationId: 'neg-1' });

  failOn.entity = 'Negotiation';
  const res = await confirmAgreementTerms(entities, { userId: BOB, negotiationId: 'neg-1' });

  assert.equal(res.locked, true);
  assert.equal(res.negotiation_converted, false);
  assert.equal(res.partial, true);
  assert.equal(db.rows('Negotiation')[0].status, 'accepted');

  failOn.entity = null;
  const repair = await confirmAgreementTerms(entities, { userId: BOB, negotiationId: 'neg-1' });
  assert.equal(repair.negotiation_converted, true);
  assert.equal(repair.partial, false);
  assert.equal(db.rows('Negotiation')[0].status, 'converted');
});

// P. Concurrent confirmation requests
test('P: simultaneous confirmations lock once and notify once', async () => {
  const { db, entities } = setup();

  const [first, second] = await Promise.all([
    confirmAgreementTerms(entities, { userId: ALICE, negotiationId: 'neg-1' }),
    confirmAgreementTerms(entities, { userId: BOB, negotiationId: 'neg-1' })
  ]);

  assert.equal(first.ok, true);
  assert.equal(second.ok, true);

  const agreement = db.rows('Agreement')[0];
  assert.equal(agreement.status, 'locked');
  assert.equal(agreement.offerer_agreed, true);
  assert.equal(agreement.worker_agreed, true);

  // Exactly one request won the lock; the other reported the settled state.
  const winners = [first, second].filter((r) => r.both_confirmed && r.already_locked === false);
  assert.equal(winners.length, 1);

  // One agreement owns the exchange: a simultaneously created duplicate is retired.
  assert.equal(db.rows('Agreement').length, 1);
  assert.equal(db.rows('Item')[0].reserved_for_agreement_id, agreement.id);
  assert.equal(db.rows('Negotiation')[0].status, 'converted');
  assert.equal(db.rows('AgreementTermsConfirmation').length, 2);
  // One row per member at most, and waitlist members are told exactly once.
  assert.equal(db.rows('Notification').length, 1);
});

// Q. Direct unauthorized writes are blocked by the applicable security rules
test('Q: the confirmation ledger is server-only', () => {
  const schema = JSON.parse(source('../base44/entities/AgreementTermsConfirmation.jsonc'));
  for (const op of ['create', 'read', 'update', 'delete']) {
    assert.deepEqual(schema.rls[op], { user_condition: { role: 'admin' } }, `${op} must be admin-only`);
  }
});

// R. Existing legitimate agreement editing still works
test('R: participants can still edit their own agreement records', () => {
  const agreement = JSON.parse(source('../base44/entities/Agreement.jsonc'));
  for (const op of ['create', 'update']) {
    const rule = JSON.stringify(agreement.rls[op]);
    assert.ok(rule.includes('data.offerer_id'), `${op} must still allow the offerer`);
    assert.ok(rule.includes('data.worker_id'), `${op} must still allow the worker`);
  }
  // Deleting the shared record would erase the other participant's history, so
  // removal is per member (hidden_for) and deletion stays with an admin.
  assert.deepEqual(agreement.rls.delete, { user_condition: { role: 'admin' } });

  // The client-side confirmation writes are gone from both entry points.
  const negotiation = source('../src/pages/Negotiation.jsx');
  assert.equal(negotiation.includes('entities.Agreement.create('), false);
  assert.equal(/offerer_agreed:\s*true/.test(negotiation), false);
  assert.equal(/worker_agreed:\s*true/.test(negotiation), false);
  assert.ok(negotiation.includes("functions.invoke('confirmAgreementTerms'"));

  const chat = source('../src/pages/Chat.jsx');
  assert.equal(/worker_agreed:\s*true/.test(chat), false);
  assert.equal(/offerer_agreed:\s*true/.test(chat), false);
  assert.equal(/status:\s*'locked'/.test(chat), false);
  assert.ok(chat.includes("functions.invoke('confirmAgreementTerms'"));
});

// S. The transition itself dispatches no email. The waiting-participant email is
//    sent by the entry after the confirmation persisted, through the shared
//    notifier (tests/agreementConfirmationEmail.test.ts).
test('S: the transition module dispatches no email itself', async () => {
  const { db, entities } = setup();
  await confirmAgreementTerms(entities, { userId: ALICE, negotiationId: 'neg-1' });
  await confirmAgreementTerms(entities, { userId: BOB, negotiationId: 'neg-1' });

  assert.equal(db.rows('EmailDelivery').length, 0);

  for (const path of [
    '../base44/shared/agreementConfirmation.ts',
    '../base44/functions/confirmAgreementTerms/entry.ts'
  ]) {
    const text = source(path);
    assert.equal(/sendEventEmail|SendEmail|EmailDelivery|sendMessageEmail/.test(text), false, path);
  }
});