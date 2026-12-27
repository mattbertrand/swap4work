// Isolated tests for the server-authoritative dispute opening (Stage 4D).
//
// Synthetic users, agreements and disputes in an in-memory entity API only: no
// database, no backend function, no email provider. Run with: node --test tests/
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { fakeDb } from './fakeLedger.ts';
import { openAgreementDispute, ELIGIBLE_DISPUTE_STATUSES } from '../base44/shared/disputeOpening.ts';

const ALICE = 'user-alice'; // listing owner / agreement offerer
const BOB = 'user-bob';     // requester / agreement worker
const CAROL = 'user-carol'; // unrelated member

function setup() {
  const db = fakeDb();
  const failOn: { entity: string | null } = { entity: null };
  db.hooks.beforeUpdateMany = (name: string) => {
    if (failOn.entity === name) throw new Error(`synthetic ${name} failure`);
  };

  const entities = {
    Agreement: db.entity('Agreement'),
    Dispute: db.entity('Dispute'),
    User: db.entity('User')
  };

  db.seed('User', { id: ALICE, full_name: 'Alice Rivera', email: 'alice@example.test' });
  db.seed('User', { id: BOB, full_name: 'Bob Chen', email: 'bob@example.test' });

  return { db, entities, failOn };
}

function seedAgreement(db: any, data: any = {}) {
  return db.seed('Agreement', {
    id: 'agr-1',
    item_id: 'item-1',
    item_title: 'Lawn mower',
    offerer_id: ALICE,
    worker_id: BOB,
    agreed_hours: 5,
    status: 'locked',
    is_locked: true,
    hours_logged: 2,
    history: [],
    ...data
  });
}

const source = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');

function srcFiles(dir: string, out: string[] = []) {
  for (const entry of readdirSync(new URL(`../${dir}/`, import.meta.url), { withFileTypes: true })) {
    const rel = `${dir}/${entry.name}`;
    if (entry.isDirectory()) srcFiles(rel, out);
    else if (/\.(jsx|js)$/.test(entry.name)) out.push(rel);
  }
  return out;
}

// A. The offerer can open a dispute
test('A: the offerer opens a dispute', async () => {
  const { db, entities } = setup();
  seedAgreement(db);

  const res = await openAgreementDispute(entities, {
    userId: ALICE, agreementId: 'agr-1', reason: 'owner_withdrew_item', description: 'Item was not handed over.'
  });

  assert.equal(res.ok, true);
  assert.equal(res.already_open, false);
  assert.equal(res.status, 'disputed');

  const disputes = db.rows('Dispute');
  assert.equal(disputes.length, 1);
  assert.equal(disputes[0].agreement_id, 'agr-1');
  assert.equal(disputes[0].opened_by, ALICE);
  assert.equal(disputes[0].opened_by_name, 'Alice Rivera');
  assert.equal(disputes[0].reason, 'owner_withdrew_item');
  assert.equal(disputes[0].status, 'open');

  const agreement = db.rows('Agreement')[0];
  assert.equal(agreement.status, 'disputed');
  assert.equal(agreement.history.at(-1).action, 'dispute_opened');
  assert.equal(agreement.history.at(-1).actor_id, ALICE);
});

// B. The worker can open a dispute
test('B: the worker opens a dispute', async () => {
  const { db, entities } = setup();
  seedAgreement(db, { status: 'in_progress' });

  const res = await openAgreementDispute(entities, {
    userId: BOB, agreementId: 'agr-1', reason: 'work_quality', description: 'Work was not completed as agreed.'
  });

  assert.equal(res.ok, true);
  assert.equal(db.rows('Dispute')[0].opened_by, BOB);
  assert.equal(db.rows('Dispute')[0].opened_by_name, 'Bob Chen');
  assert.equal(db.rows('Agreement')[0].status, 'disputed');
});

// C. A nonparticipant cannot open a dispute
test('C: a nonparticipant is rejected and writes nothing', async () => {
  const { db, entities } = setup();
  seedAgreement(db);

  const res = await openAgreementDispute(entities, {
    userId: CAROL, agreementId: 'agr-1', reason: 'other', description: 'Trying to interfere.'
  });

  assert.equal(res.ok, false);
  assert.equal(res.httpStatus, 403);
  assert.equal(db.rows('Dispute').length, 0);
  assert.equal(db.rows('Agreement')[0].status, 'locked');
});

// D. An unauthenticated caller cannot open a dispute
test('D: an unauthenticated caller is rejected', async () => {
  const { db, entities } = setup();
  seedAgreement(db);

  const res = await openAgreementDispute(entities, {
    userId: '', agreementId: 'agr-1', reason: 'other', description: 'No session.'
  });

  assert.equal(res.ok, false);
  assert.equal(res.httpStatus, 401);
  assert.equal(db.rows('Dispute').length, 0);

  // The handler authenticates first and never trusts a supplied identity.
  const handler = source('../base44/functions/openDispute/entry.ts');
  assert.ok(handler.includes('getActiveUser(base44)'));
  assert.ok(handler.includes('userId: user.id'));
  assert.equal(/body\.(user_id|opened_by|opened_by_name|role)/.test(handler), false);
});

// E. A forged opened_by is ignored
test('E: a client-supplied opened_by is ignored', async () => {
  const { db, entities } = setup();
  seedAgreement(db);

  const res = await openAgreementDispute(entities, {
    userId: BOB,
    agreementId: 'agr-1',
    reason: 'hours_dispute',
    description: 'Hours were logged that I did not work.',
    // Junk a malicious client might send — every one of these is ignored.
    opened_by: ALICE,
    opened_by_name: 'Alice Rivera',
    status: 'closed'
  } as any);

  assert.equal(res.ok, true);
  const dispute = db.rows('Dispute')[0];
  assert.equal(dispute.opened_by, BOB);
  assert.equal(dispute.opened_by_name, 'Bob Chen');
  assert.equal(dispute.status, 'open');
});

// F. A supplied identity or role cannot name another member's agreement
test('F: another member\'s agreement cannot be named', async () => {
  const { db, entities } = setup();
  db.seed('User', { id: CAROL, full_name: 'Carol Diaz' });
  db.seed('Agreement', {
    id: 'agr-other', item_id: 'item-2', item_title: 'Ladder',
    offerer_id: CAROL, worker_id: 'user-dave', status: 'locked', history: []
  });

  const res = await openAgreementDispute(entities, {
    userId: BOB, agreementId: 'agr-other', reason: 'other', description: 'Not mine.', role: 'offerer'
  } as any);

  assert.equal(res.ok, false);
  assert.equal(res.httpStatus, 403);
  assert.equal(db.rows('Dispute').length, 0);
  assert.equal(db.rows('Agreement')[0].status, 'locked');
});

// G. An agreement that is already disputed is recognised, not duplicated
test('G: an already disputed agreement is recognised', async () => {
  const { db, entities } = setup();
  seedAgreement(db, { status: 'disputed' });
  db.seed('Dispute', {
    id: 'disp-1', agreement_id: 'agr-1', opened_by: ALICE, opened_by_name: 'Alice Rivera',
    reason: 'other', description: 'First report.', status: 'open'
  });

  const res = await openAgreementDispute(entities, {
    userId: BOB, agreementId: 'agr-1', reason: 'other', description: 'Second report.'
  });

  assert.equal(res.ok, true);
  assert.equal(res.already_open, true);
  assert.equal(res.dispute_id, 'disp-1');
  assert.equal(db.rows('Dispute').length, 1);
  assert.equal(db.rows('Agreement')[0].status, 'disputed');
});

// H. A completed agreement cannot be disputed
test('H: a completed agreement is rejected', async () => {
  const { db, entities } = setup();
  seedAgreement(db, { status: 'completed' });

  const res = await openAgreementDispute(entities, {
    userId: BOB, agreementId: 'agr-1', reason: 'other', description: 'Too late.'
  });

  assert.equal(res.ok, false);
  assert.equal(res.httpStatus, 409);
  assert.equal(db.rows('Dispute').length, 0);
  assert.equal(db.rows('Agreement')[0].status, 'completed');
});

// I. Cancelled agreements cannot be disputed
test('I: cancelled agreements are rejected', async () => {
  for (const status of ['cancelled', 'cancelled_mutual']) {
    const { db, entities } = setup();
    seedAgreement(db, { status });

    const res = await openAgreementDispute(entities, {
      userId: BOB, agreementId: 'agr-1', reason: 'other', description: 'Too late.'
    });

    assert.equal(res.ok, false, `${status} must be rejected`);
    assert.equal(res.httpStatus, 409);
    assert.equal(db.rows('Dispute').length, 0, `${status} must create no dispute`);
    assert.equal(db.rows('Agreement')[0].status, status);
  }
});

// I2. States that are neither in progress nor terminal are rejected too
test('I2: proposed and ready_for_handover are rejected', async () => {
  for (const status of ['proposed', 'ready_for_handover']) {
    const { db, entities } = setup();
    seedAgreement(db, { status });

    const res = await openAgreementDispute(entities, {
      userId: ALICE, agreementId: 'agr-1', reason: 'other', description: 'Not yet.'
    });

    assert.equal(res.ok, false, `${status} must be rejected`);
    assert.equal(res.httpStatus, 409);
    assert.equal(db.rows('Dispute').length, 0);
  }
  assert.deepEqual(ELIGIBLE_DISPUTE_STATUSES, ['locked', 'in_progress']);
});

// I3. A missing or self-dealt agreement is rejected
test('I3: a missing or invalid agreement is rejected', async () => {
  const { db, entities } = setup();

  const missing = await openAgreementDispute(entities, {
    userId: ALICE, agreementId: 'agr-missing', reason: 'other', description: 'Nothing here.'
  });
  assert.equal(missing.httpStatus, 404);

  db.seed('Agreement', {
    id: 'agr-self', item_id: 'item-1', offerer_id: ALICE, worker_id: ALICE, status: 'locked', history: []
  });
  const selfDealt = await openAgreementDispute(entities, {
    userId: ALICE, agreementId: 'agr-self', reason: 'other', description: 'Myself.'
  });
  assert.equal(selfDealt.httpStatus, 400);
  assert.equal(db.rows('Dispute').length, 0);
});

// J. Reason and description are validated server-side
test('J: invalid reason or description is rejected', async () => {
  const { db, entities } = setup();
  seedAgreement(db);

  const noReason = await openAgreementDispute(entities, {
    userId: BOB, agreementId: 'agr-1', reason: '', description: 'Something happened.'
  });
  assert.equal(noReason.httpStatus, 400);

  const badReason = await openAgreementDispute(entities, {
    userId: BOB, agreementId: 'agr-1', reason: 'because', description: 'Something happened.'
  });
  assert.equal(badReason.httpStatus, 400);

  const noDescription = await openAgreementDispute(entities, {
    userId: BOB, agreementId: 'agr-1', reason: 'other', description: '   '
  });
  assert.equal(noDescription.httpStatus, 400);

  assert.equal(db.rows('Dispute').length, 0);
  assert.equal(db.rows('Agreement')[0].status, 'locked');

  // Every reason the schema allows is accepted: no legitimate report is broken.
  const schema = JSON.parse(source('../base44/entities/Dispute.jsonc'));
  for (const reason of schema.properties.reason.enum) {
    const { db: fresh, entities: freshEntities } = setup();
    seedAgreement(fresh);
    const res = await openAgreementDispute(freshEntities, {
      userId: BOB, agreementId: 'agr-1', reason, description: 'Reported from the app.'
    });
    assert.equal(res.ok, true, `${reason} must be accepted`);
  }
});

// K. A repeated submission by the same participant is idempotent
test('K: a repeated submission creates no second dispute', async () => {
  const { db, entities } = setup();
  seedAgreement(db);

  const first = await openAgreementDispute(entities, {
    userId: BOB, agreementId: 'agr-1', reason: 'work_quality', description: 'First report.'
  });
  const second = await openAgreementDispute(entities, {
    userId: BOB, agreementId: 'agr-1', reason: 'work_quality', description: 'First report.'
  });

  assert.equal(first.ok, true);
  assert.equal(first.already_open, false);
  assert.equal(second.ok, true);
  assert.equal(second.already_open, true);
  assert.equal(second.dispute_id, first.dispute_id);
  assert.equal(db.rows('Dispute').length, 1);
});

// L. The other participant submitting while a dispute exists adds nothing
test('L: the second participant cannot open a second dispute', async () => {
  const { db, entities } = setup();
  seedAgreement(db);

  await openAgreementDispute(entities, {
    userId: ALICE, agreementId: 'agr-1', reason: 'owner_withdrew_item', description: 'Not handed over.'
  });
  const second = await openAgreementDispute(entities, {
    userId: BOB, agreementId: 'agr-1', reason: 'work_quality', description: 'Disagree.'
  });

  assert.equal(second.ok, true);
  assert.equal(second.already_open, true);
  assert.equal(db.rows('Dispute').length, 1);
  assert.equal(db.rows('Dispute')[0].opened_by, ALICE);
});

// M. Concurrent attempts produce exactly one dispute and one transition
test('M: concurrent attempts open one dispute', async () => {
  const { db, entities } = setup();
  seedAgreement(db);

  const [a, b] = await Promise.all([
    openAgreementDispute(entities, { userId: ALICE, agreementId: 'agr-1', reason: 'other', description: 'From the offerer.' }),
    openAgreementDispute(entities, { userId: BOB, agreementId: 'agr-1', reason: 'other', description: 'From the worker.' })
  ]);

  assert.equal(a.ok, true);
  assert.equal(b.ok, true);
  assert.equal(db.rows('Dispute').length, 1, 'exactly one dispute row');
  assert.equal(db.rows('Agreement')[0].status, 'disputed');

  // Exactly one request performed the transition; the other recognised it.
  const winners = [a, b].filter((r) => r.already_open === false);
  assert.equal(winners.length, 1);
  assert.equal(db.rows('Dispute')[0].id, winners[0].dispute_id);
  assert.equal(db.rows('Agreement')[0].history.filter((h: any) => h.action === 'dispute_opened').length, 1);
});

// N. The transition failing leaves no orphan dispute and reports honestly
test('N: a failed agreement transition is reported and leaves no dispute', async () => {
  const { db, entities, failOn } = setup();
  seedAgreement(db);

  failOn.entity = 'Agreement';
  const res = await openAgreementDispute(entities, {
    userId: BOB, agreementId: 'agr-1', reason: 'other', description: 'Something happened.'
  });

  assert.equal(res.ok, false);
  assert.equal(res.httpStatus, 503);
  assert.equal(db.rows('Agreement')[0].status, 'locked', 'never falsely reported as disputed');
  assert.equal(db.rows('Dispute').length, 0, 'the created row was retired');
});

// O. A retry after the failure completes the transition without duplicating
test('O: a retry completes an interrupted dispute opening', async () => {
  const { db, entities, failOn } = setup();
  seedAgreement(db);

  failOn.entity = 'Agreement';
  await openAgreementDispute(entities, {
    userId: BOB, agreementId: 'agr-1', reason: 'other', description: 'Something happened.'
  });
  failOn.entity = null;

  const retry = await openAgreementDispute(entities, {
    userId: BOB, agreementId: 'agr-1', reason: 'other', description: 'Something happened.'
  });

  assert.equal(retry.ok, true);
  assert.equal(retry.already_open, false);
  assert.equal(db.rows('Dispute').length, 1);
  assert.equal(db.rows('Agreement')[0].status, 'disputed');
});

// O2. An orphan dispute (retirement also failed) is repaired, not duplicated
test('O2: an existing dispute on a live agreement is repaired', async () => {
  const { db, entities } = setup();
  seedAgreement(db);
  db.seed('Dispute', {
    id: 'disp-orphan', agreement_id: 'agr-1', opened_by: BOB, opened_by_name: 'Bob Chen',
    reason: 'other', description: 'Interrupted attempt.', status: 'open'
  });

  const res = await openAgreementDispute(entities, {
    userId: BOB, agreementId: 'agr-1', reason: 'other', description: 'Interrupted attempt.'
  });

  assert.equal(res.ok, true);
  assert.equal(res.already_open, true);
  assert.equal(res.repaired, true);
  assert.equal(res.dispute_id, 'disp-orphan');
  assert.equal(db.rows('Dispute').length, 1);
  assert.equal(db.rows('Agreement')[0].status, 'disputed');
});

// P. A resolved dispute never blocks a new one, and is not resurrected
test('P: a resolved dispute does not block a later one', async () => {
  const { db, entities } = setup();
  seedAgreement(db);
  db.seed('Dispute', {
    id: 'disp-old', agreement_id: 'agr-1', opened_by: ALICE, opened_by_name: 'Alice Rivera',
    reason: 'other', description: 'Older report.', status: 'resolved'
  });

  const res = await openAgreementDispute(entities, {
    userId: BOB, agreementId: 'agr-1', reason: 'work_quality', description: 'New report.'
  });

  assert.equal(res.ok, true);
  assert.equal(res.already_open, false);
  assert.equal(db.rows('Dispute').length, 2);
  assert.equal(db.rows('Dispute')[0].status, 'resolved', 'the old dispute is untouched');
});

// Q. No user-facing path creates a dispute directly any more
test('Q: direct frontend dispute creation is removed', () => {
  const chat = source('../src/pages/Chat.jsx');
  assert.equal(/Dispute\.create\(/.test(chat), false);
  assert.equal(/entities\.Dispute/.test(chat), false);
  assert.ok(chat.includes("functions.invoke('openDispute'"));
  assert.equal(/opened_by/.test(chat), false);

  for (const file of srcFiles('src')) {
    const text = source(`../${file}`);
    assert.equal(/Dispute\.create\(/.test(text), false, `${file} must not create disputes`);
  }
});

// R. No user-facing path writes the disputed status directly any more
test('R: direct disputed status writes are removed', () => {
  for (const file of srcFiles('src')) {
    const text = source(`../${file}`);
    assert.equal(/status:\s*['"]disputed['"]/.test(text), false, `${file} must not write disputed`);
  }
  // The status is still read for display, which is expected.
  assert.ok(source('../src/pages/Chat.jsx').includes("status === 'disputed'"));
});

// S. Dispute records are server-only; the Agreement limitation is documented
test('S: dispute writes are server-only', () => {
  const dispute = JSON.parse(source('../base44/entities/Dispute.jsonc'));
  assert.deepEqual(dispute.rls.create, { user_condition: { role: 'admin' } });
  assert.deepEqual(dispute.rls.update, { user_condition: { role: 'admin' } });
  assert.deepEqual(dispute.rls.delete, { user_condition: { role: 'admin' } });
  // The opener (and admins) can still read their own dispute.
  assert.equal(JSON.stringify(dispute.rls.read).includes('data.opened_by'), true);

  // Known limitation: Base44 RLS is record-level, so participants can still
  // update other Agreement fields (time tracking, cancellation UI). A forged
  // disputed status cannot create a dispute record, because Dispute writes are
  // now server-only, and it is never treated as evidence of one.
  const agreement = JSON.parse(source('../base44/entities/Agreement.jsonc'));
  assert.ok(JSON.stringify(agreement.rls.update).includes('data.offerer_id'));
  assert.ok(JSON.stringify(agreement.rls.update).includes('data.worker_id'));
});

// T. No new email or notification was introduced by this stage
test('T: dispute opening sends no email and no notification', async () => {
  const { db, entities } = setup();
  seedAgreement(db);

  await openAgreementDispute(entities, {
    userId: BOB, agreementId: 'agr-1', reason: 'other', description: 'Something happened.'
  });

  assert.equal(db.rows('EmailDelivery').length, 0);
  assert.equal(db.rows('Notification').length, 0);

  const handler = source('../base44/functions/openDispute/entry.ts');
  assert.equal(/sendEventEmail|SendEmail|EmailDelivery|sendMessageEmail|Notification/.test(handler), false);

  // Stage 4B agreement-confirmation email is untouched.
  const email = source('../base44/shared/email.ts');
  assert.ok(email.includes("agreement_confirmation: 'transactional_essential'"));
  assert.ok(source('../base44/shared/agreementConfirmation.ts').includes('export async function confirmAgreementTerms'));
});