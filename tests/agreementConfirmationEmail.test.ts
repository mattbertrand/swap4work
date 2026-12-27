// Isolated tests for the agreement first-confirmation email.
//
// Synthetic members, agreements, negotiations and confirmation-ledger rows, an
// in-memory entity API and a mock provider only: no database, no backend
// function, no real email. Run with: node --test tests/
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fakeDb, fakeBase44 } from './fakeLedger.ts';
import { confirmAgreementTerms } from '../base44/shared/agreementConfirmation.ts';
import {
  notifyAgreementWaitingConfirmation,
  agreementConfirmationKey,
  agreementConfirmationLink
} from '../base44/shared/agreementConfirmationEmail.ts';
import { messageCooldownActive, finishSent } from '../base44/shared/email.ts';

const ALICE = 'user-alice'; // listing owner / agreement offerer
const BOB = 'user-bob';     // requester / agreement worker
const CAROL = 'user-carol'; // unrelated member

function source(path: string) {
  return readFileSync(new URL(path, import.meta.url), 'utf8');
}

function setup(opts: {
  provider?: (args: any) => Promise<any>;
  bobLanguage?: string;
  bobPrefs?: Record<string, any>;
} = {}) {
  const db = fakeDb();
  const { base44, calls } = fakeBase44(db, opts.provider, [
    'Agreement',
    'AgreementTermsConfirmation',
    'Negotiation',
    'Item',
    'Notification',
    'ItemWaitlist'
  ]);

  db.seed('User', {
    id: ALICE,
    email: 'alice@example.test',
    full_name: 'Alice Anders',
    display_name: 'Alice Anders',
    language: 'en',
    email_prefs: { activity: true, digest: true, community: true }
  });
  db.seed('User', {
    id: BOB,
    email: 'bob@example.test',
    full_name: 'Bob Brown',
    display_name: 'Bob Brown',
    language: opts.bobLanguage || 'en',
    email_prefs: opts.bobPrefs || { activity: true, digest: true, community: true }
  });
  db.seed('User', {
    id: CAROL,
    email: 'carol@example.test',
    full_name: 'Carol Clark',
    display_name: 'Carol Clark',
    language: 'en',
    email_prefs: { activity: true, digest: true, community: true }
  });

  const entities = {
    Agreement: db.entity('Agreement'),
    AgreementTermsConfirmation: db.entity('AgreementTermsConfirmation'),
    Negotiation: db.entity('Negotiation'),
    Item: db.entity('Item'),
    Notification: db.entity('Notification'),
    ItemWaitlist: db.entity('ItemWaitlist')
  };

  return { db, base44, calls, entities };
}

function seedAgreement(db: any, data: Record<string, any> = {}) {
  return db.seed('Agreement', {
    id: 'agr-1',
    item_id: 'item-1',
    item_title: 'Lawn mower',
    offerer_id: ALICE,
    offerer_name: 'Alice Anders',
    worker_id: BOB,
    worker_name: 'Bob Brown',
    agreed_hours: 5,
    status: 'proposed',
    is_locked: false,
    offerer_agreed: false,
    worker_agreed: false,
    ...data
  });
}

function seedNegotiation(db: any) {
  db.seed('Item', {
    id: 'item-1', title: 'Lawn mower', offerer_id: ALICE, status: 'active', listing_type: 'item'
  });
  db.seed('Negotiation', {
    id: 'neg-1',
    item_id: 'item-1',
    item_title: 'Lawn mower',
    offerer_id: ALICE,
    offerer_name: 'Alice Anders',
    bidder_id: BOB,
    bidder_name: 'Bob Brown',
    status: 'accepted',
    agreed_hours: 5,
    initial_offer_hours: 5
  });
}

function recordConfirmation(db: any, userId: string, role: string) {
  return db.seed('AgreementTermsConfirmation', {
    agreement_id: 'agr-1',
    user_id: userId,
    role,
    confirmed_date: new Date().toISOString()
  });
}

// Mirrors confirmAgreementTerms/entry.ts: the transition runs first, and the
// waiting email is attempted only when the caller's confirmation persisted and
// the agreement is still waiting (both_confirmed === false).
async function confirmThroughFunction(env: any, userId: string, negotiationId?: string, agreementId?: string) {
  const result = await confirmAgreementTerms(env.entities, { userId, negotiationId, agreementId });
  if (!result.ok) return { result, email: null };
  const email = result.both_confirmed === false
    ? await notifyAgreementWaitingConfirmation(env.base44, {
        agreementId: result.agreement_id,
        actorId: userId
      })
    : null;
  return { result, email };
}

// A. The offerer accepted first: the worker is asked to confirm
test('A: offerer confirmed first sends the worker one waiting email', async () => {
  const env = setup();
  seedAgreement(env.db);
  recordConfirmation(env.db, ALICE, 'offerer');

  const res = await notifyAgreementWaitingConfirmation(env.base44, { agreementId: 'agr-1', actorId: ALICE });

  assert.equal(res.sent, true);
  assert.equal(env.calls.length, 1);
  assert.equal(env.calls[0].to, 'bob@example.test');
  assert.equal(env.calls[0].template_name, 'Notification');
  assert.equal(env.calls[0].category, 'transactional');
  assert.ok(env.calls[0].variables.cta_url.endsWith('/agreementdetail?id=agr-1'));

  const rows = env.db.rows('EmailDelivery');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].dedupe_key, 'agreement_confirmation:agr-1:user-bob');
  assert.equal(rows[0].event_type, 'agreement_confirmation');
  assert.equal(rows[0].category, 'transactional_essential');
  assert.equal(rows[0].related_id, 'agr-1');
  assert.equal(rows[0].related_type, 'agreement');
  assert.equal(rows[0].status, 'sent');
});

// B. The worker accepted first: the offerer is asked to confirm
test('B: worker confirmed first sends the offerer one waiting email', async () => {
  const env = setup();
  seedAgreement(env.db);
  recordConfirmation(env.db, BOB, 'worker');

  const res = await notifyAgreementWaitingConfirmation(env.base44, { agreementId: 'agr-1', actorId: BOB });

  assert.equal(res.sent, true);
  assert.equal(env.calls.length, 1);
  assert.equal(env.calls[0].to, 'alice@example.test');
  assert.equal(env.db.rows('EmailDelivery')[0].dedupe_key, 'agreement_confirmation:agr-1:user-alice');
});

// C. A first confirmation made through confirmAgreementTerms
test('C: a first confirmation through confirmAgreementTerms emails the other participant', async () => {
  const env = setup();
  seedNegotiation(env.db);

  const { result, email } = await confirmThroughFunction(env, BOB, 'neg-1');

  assert.equal(result.ok, true);
  assert.equal(result.both_confirmed, false);
  assert.equal(email.sent, true);
  assert.equal(env.calls.length, 1);
  // BOB is the worker, so the offerer is the member who still has to confirm.
  assert.equal(env.calls[0].to, 'alice@example.test');
  assert.equal(env.db.rows('EmailDelivery')[0].dedupe_key, `agreement_confirmation:${result.agreement_id}:user-alice`);
});

// D. The second confirmation locks the agreement and sends nothing
test('D: the second confirmation locks and sends no waiting email', async () => {
  const env = setup();
  seedNegotiation(env.db);

  const first = await confirmThroughFunction(env, BOB, 'neg-1');
  assert.equal(first.email.sent, true);

  const second = await confirmThroughFunction(env, ALICE, 'neg-1');
  assert.equal(second.result.both_confirmed, true);
  assert.equal(second.result.locked, true);
  assert.equal(second.result.status, 'locked');
  assert.equal(second.email, null);
  assert.equal(env.calls.length, 1, 'only the first-confirmation email');

  // Even if the notifier were reached, a locked agreement has nobody waiting.
  const direct = await notifyAgreementWaitingConfirmation(env.base44, {
    agreementId: second.result.agreement_id,
    actorId: ALICE
  });
  assert.equal(direct.sent, false);
  assert.equal(direct.reason, 'not_waiting');
  assert.equal(env.calls.length, 1);
});

// E. Repeating the first confirmation creates no second logical email
test('E: a repeated first confirmation creates no duplicate email', async () => {
  const env = setup();
  seedAgreement(env.db);
  recordConfirmation(env.db, ALICE, 'offerer');

  const first = await notifyAgreementWaitingConfirmation(env.base44, { agreementId: 'agr-1', actorId: ALICE });
  const again = await notifyAgreementWaitingConfirmation(env.base44, { agreementId: 'agr-1', actorId: ALICE });

  assert.equal(first.sent, true);
  assert.equal(again.sent, false);
  assert.equal(again.reason, 'duplicate');
  assert.equal(env.calls.length, 1);
  assert.equal(env.db.rows('EmailDelivery').length, 1);
});

// F. Both confirmation paths resolve to the same dedupe key
test('F: acceptance and later confirmation share one key per agreement and recipient', async () => {
  // Path A: the offerer accepted first, the worker is waiting.
  const viaAcceptance = setup();
  seedAgreement(viaAcceptance.db);
  recordConfirmation(viaAcceptance.db, ALICE, 'offerer');
  await notifyAgreementWaitingConfirmation(viaAcceptance.base44, { agreementId: 'agr-1', actorId: ALICE });

  // Path B: the offerer confirmed through the function, the worker is waiting.
  const viaFunction = setup();
  seedNegotiation(viaFunction.db);
  seedAgreement(viaFunction.db);
  await confirmThroughFunction(viaFunction, ALICE, null, 'agr-1');

  const keyA = viaAcceptance.db.rows('EmailDelivery')[0].dedupe_key;
  const keyB = viaFunction.db.rows('EmailDelivery')[0].dedupe_key;
  assert.equal(keyA, agreementConfirmationKey('agr-1', BOB));
  assert.equal(keyA, keyB);

  // Reaching the event again from the other path adds no second email.
  const repeat = await notifyAgreementWaitingConfirmation(viaFunction.base44, { agreementId: 'agr-1', actorId: ALICE });
  assert.equal(repeat.sent, false);
  assert.equal(viaFunction.calls.length, 1);
  assert.equal(viaFunction.db.rows('EmailDelivery').length, 1);
});

// G. The member who confirmed never receives the waiting email
test('G: the confirming participant is never the recipient', async () => {
  const env = setup();
  seedAgreement(env.db);
  recordConfirmation(env.db, ALICE, 'offerer');

  // BOB is the member who has not confirmed, so he is the one still waiting.
  const res = await notifyAgreementWaitingConfirmation(env.base44, { agreementId: 'agr-1', actorId: BOB });

  assert.equal(res.sent, false);
  assert.equal(res.reason, 'actor_is_recipient');
  assert.equal(env.calls.length, 0);
  assert.equal(env.db.rows('EmailDelivery').length, 0);
});

// H. A non-participant cannot trigger the email
test('H: a non-participant cannot trigger the email', async () => {
  const env = setup();
  seedNegotiation(env.db);

  const { result, email } = await confirmThroughFunction(env, CAROL, 'neg-1');
  assert.equal(result.ok, false);
  assert.equal(result.httpStatus, 403);
  assert.equal(email, null);
  assert.equal(env.calls.length, 0);

  seedAgreement(env.db);
  recordConfirmation(env.db, ALICE, 'offerer');
  const direct = await notifyAgreementWaitingConfirmation(env.base44, { agreementId: 'agr-1', actorId: CAROL });
  assert.equal(direct.sent, false);
  assert.equal(direct.reason, 'forbidden');
  assert.equal(env.calls.length, 0);
});

// I. A confirmation that did not persist sends nothing
test('I: a failed confirmation persistence dispatches no email', async () => {
  const env = setup();
  seedNegotiation(env.db);
  env.entities.AgreementTermsConfirmation.create = async () => {
    throw new Error('synthetic ledger failure');
  };

  const { result, email } = await confirmThroughFunction(env, ALICE, 'neg-1');

  assert.equal(result.ok, false);
  assert.equal(result.httpStatus, 503);
  assert.equal(email, null);
  assert.equal(env.calls.length, 0);
  assert.equal(env.db.rows('EmailDelivery').length, 0);

  // The acceptance path only sets its flag inside the successful ledger write.
  const accept = source('../base44/functions/respondToNegotiation/entry.ts');
  const createAt = accept.indexOf('db.AgreementTermsConfirmation.create(');
  const flagAt = accept.indexOf('firstConfirmationRecorded = true;');
  const notifyAt = accept.indexOf('if (agreement && firstConfirmationRecorded)');
  assert.ok(createAt > 0 && flagAt > createAt, 'the flag is set only after the ledger write');
  assert.ok(notifyAt > flagAt, 'the email is attempted only after the flag');
});

// J. A failed dispatch never undoes the confirmation, and stays retryable
test('J: a provider failure keeps the confirmation and the retry path', async () => {
  const env = setup({ provider: async () => ({ success: false, reason: 'rate_limited' }) });
  seedNegotiation(env.db);

  const { result, email } = await confirmThroughFunction(env, BOB, 'neg-1');

  assert.equal(result.ok, true);
  assert.equal(result.both_confirmed, false);
  assert.equal(email.sent, false);

  const agreement = env.db.rows('Agreement')[0];
  assert.equal(agreement.status, 'proposed');
  assert.equal(env.db.rows('AgreementTermsConfirmation').length, 1);

  const rows = env.db.rows('EmailDelivery');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].status, 'failed');
  assert.equal(rows[0].outcome, 'retryable');
  assert.ok(rows[0].payload.copy && rows[0].payload.linkPath, 'the sweep can resend the same words');

  // A repeat does not create a second logical event.
  await notifyAgreementWaitingConfirmation(env.base44, { agreementId: result.agreement_id, actorId: BOB });
  assert.equal(env.db.rows('EmailDelivery').length, 1);
});

// K. An ambiguous provider result is held and never resent automatically
test('K: an ambiguous provider result is held', async () => {
  const env = setup({
    provider: async () => {
      throw new Error('synthetic provider timeout');
    }
  });
  seedAgreement(env.db);
  recordConfirmation(env.db, ALICE, 'offerer');

  const first = await notifyAgreementWaitingConfirmation(env.base44, { agreementId: 'agr-1', actorId: ALICE });
  assert.equal(first.sent, false);
  assert.equal(first.reason, 'provider_outcome_unknown');

  const row = env.db.rows('EmailDelivery')[0];
  assert.equal(row.status, 'held');
  assert.equal(row.outcome, 'ambiguous');
  assert.equal(row.hold_reason, 'provider_outcome_unknown');

  const repeat = await notifyAgreementWaitingConfirmation(env.base44, { agreementId: 'agr-1', actorId: ALICE });
  assert.equal(repeat.sent, false);
  assert.equal(repeat.reason, 'held');
  assert.equal(env.calls.length, 1, 'a held delivery is never resent automatically');
  assert.equal(env.db.rows('EmailDelivery')[0].status, 'held');
});

// L. English recipient
test('L: an English recipient gets the English copy', async () => {
  const env = setup();
  seedAgreement(env.db);
  recordConfirmation(env.db, ALICE, 'offerer');

  await notifyAgreementWaitingConfirmation(env.base44, { agreementId: 'agr-1', actorId: ALICE });

  const vars = env.calls[0].variables;
  assert.equal(vars.subject, 'Your exchange is waiting for your confirmation');
  assert.match(vars.body, /Alice A\. confirmed the details of your exchange for "Lawn mower"/);
  assert.match(vars.body, /waiting for your confirmation/);
  assert.equal(env.db.rows('EmailDelivery')[0].language, 'en');
});

// M. Spanish recipient
test('M: a Spanish recipient gets the Spanish copy', async () => {
  const env = setup({ bobLanguage: 'es' });
  seedAgreement(env.db);
  recordConfirmation(env.db, ALICE, 'offerer');

  await notifyAgreementWaitingConfirmation(env.base44, { agreementId: 'agr-1', actorId: ALICE });

  const vars = env.calls[0].variables;
  assert.equal(vars.subject, 'Tu intercambio espera tu confirmación');
  assert.match(vars.body, /Alice A\. confirmó los detalles de tu intercambio por «Lawn mower»/);
  assert.match(vars.body, /espera tu confirmación/);
  assert.equal(env.db.rows('EmailDelivery')[0].language, 'es');
});

// N. The essential agreement email ignores the activity preference
test('N: the essential agreement email is sent with activity disabled', async () => {
  const env = setup({ bobPrefs: { activity: false, digest: false, community: false } });
  seedAgreement(env.db);
  recordConfirmation(env.db, ALICE, 'offerer');

  const res = await notifyAgreementWaitingConfirmation(env.base44, { agreementId: 'agr-1', actorId: ALICE });

  assert.equal(res.sent, true);
  assert.equal(env.calls.length, 1);
  assert.equal(env.db.rows('EmailDelivery')[0].category, 'transactional_essential');
});

// O. Locked, cancelled or disputed agreements have nobody waiting
test('O: a locked or cancelled agreement sends no waiting email', async () => {
  for (const status of ['locked', 'in_progress', 'cancelled', 'cancelled_mutual', 'disputed', 'completed']) {
    const env = setup();
    seedAgreement(env.db, { status, is_locked: status !== 'cancelled' });
    recordConfirmation(env.db, ALICE, 'offerer');

    const res = await notifyAgreementWaitingConfirmation(env.base44, { agreementId: 'agr-1', actorId: ALICE });
    assert.equal(res.sent, false, status);
    assert.equal(res.reason, 'not_waiting', status);
    assert.equal(env.calls.length, 0, status);
  }
});

// P. Stage 2 claim-token ownership still guards every write
test('P: claim-token ownership still protects the delivery row', async () => {
  const env = setup();
  seedAgreement(env.db);
  recordConfirmation(env.db, ALICE, 'offerer');

  await notifyAgreementWaitingConfirmation(env.base44, { agreementId: 'agr-1', actorId: ALICE });

  const row = env.db.rows('EmailDelivery')[0];
  assert.equal(row.status, 'sent');
  assert.equal(row.send_state, 'dispatched');
  assert.equal(row.claim_token, undefined, 'the token is released when the claim ends');

  // A worker that lost the claim can never overwrite the finished row.
  const delivery = { EmailDelivery: env.db.entity('EmailDelivery') };
  const stolen = await finishSent(delivery, { id: row.id, claim_token: 'stale-token' });
  assert.equal(stolen, false);
  assert.equal(env.db.rows('EmailDelivery')[0].status, 'sent');
});

// Q. Stage 3 message cooldown is untouched by this event
test('Q: an agreement email does not affect the message cooldown', async () => {
  const env = setup();
  seedAgreement(env.db);
  recordConfirmation(env.db, ALICE, 'offerer');
  await notifyAgreementWaitingConfirmation(env.base44, { agreementId: 'agr-1', actorId: ALICE });

  const row = env.db.rows('EmailDelivery')[0];
  // Same conversation id and recipient as a message thread would use.
  await env.db.entity('EmailDelivery').updateMany(
    { id: row.id },
    { $set: { related_id: 'neg-1', user_id: BOB } }
  );

  const blocked = await messageCooldownActive({ EmailDelivery: env.db.entity('EmailDelivery') }, {
    threadId: 'neg-1',
    recipientId: BOB
  });
  assert.equal(blocked, false, 'only message_new rows take part in the cooldown');
});

// R. The existing offer_accepted notification and email are untouched
test('R: offer_accepted keeps its own notification and dedupe key', async () => {
  const accept = source('../base44/functions/respondToNegotiation/entry.ts');

  assert.ok(accept.includes("eventType: 'offer_accepted'"));
  assert.ok(accept.includes('dedupeKey: `offer_accepted:${negotiationId}`'));
  assert.ok(accept.includes("type: 'offer_accepted'"));
  assert.ok(accept.includes('notifyAgreementWaitingConfirmation'));
  // The waiting email never reuses or renames the acceptance event.
  assert.equal(/agreement_confirmation:/.test(accept), false);

  const email = source('../base44/shared/email.ts');
  assert.ok(email.includes("offer_accepted: 'transactional_activity'"));
  assert.ok(email.includes("subject: 'Your offer has been accepted!'"));
});

// S. Nothing reaches a real provider
test('S: every send goes to the injected mock provider', async () => {
  const env = setup();
  seedAgreement(env.db);
  recordConfirmation(env.db, ALICE, 'offerer');
  await notifyAgreementWaitingConfirmation(env.base44, { agreementId: 'agr-1', actorId: ALICE });

  assert.equal(env.calls.length, 1);
  assert.equal(env.calls[0].to, 'bob@example.test');

  assert.ok(env.calls[0].variables.cta_url.endsWith(agreementConfirmationLink('agr-1')));

  const module = source('../base44/shared/agreementConfirmationEmail.ts');
  assert.equal(/integrations\.Core/.test(module), false, 'the module only uses the ledger helper');
});