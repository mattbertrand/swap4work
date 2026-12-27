// Transactional email delivery for Swap4Work.
//
// Every send is recorded in the EmailDelivery ledger before the provider call,
// keyed by a dedupe_key that identifies ONE logical event. The row is claimed
// with an atomic conditional update, so of two workers racing for the same
// event exactly one gets `updated: 1` and the other sends nothing.
//
// Base44 entities have no unique constraints and no atomic create-if-absent, so
// uniqueness of the dedupe_key cannot be enforced by the database. Deduplication
// is therefore fail-closed convergence, not a guarantee:
//   1. the earliest row for a key is the canonical owner; duplicate rows are
//      retired as `skipped/duplicate`;
//   2. that canonical row is claimed with an atomic conditional update;
//   3. immediately before the provider call, ownership is re-confirmed and the
//      send is abandoned when another row for the key could still dispatch.
// A duplicate row created by a racing worker that is still not visible to that
// check cannot be detected. Exactly-once delivery would need a platform-enforced
// unique index (or an atomic create-if-absent) on dedupe_key.
//
// A claim is owned through its `claim_token`. The token is minted inside the
// conditional update that acquires the claim, and EVERY later write — the
// dispatch marker, a success, a refusal, an error, a hold, recovery — matches on
// id + status + token, so a worker whose lease expired and whose row was taken
// over matches no row and changes nothing. A zero-row update means ownership is
// gone and the worker stops; it never falls back to writing by id.
//
// The provider has no documented idempotency key, so acceptance cannot be
// reconciled. A thrown provider error is therefore AMBIGUOUS: the message may
// have been accepted. Ambiguous rows are held for an administrator and are
// never resent automatically. Only a definite pre-send failure or a definite
// transient provider refusal is ever retried.
//
// Email is always best-effort. A failure is recorded and returned, never
// thrown, so the member's action (negotiation, message, handover) always
// succeeds even when the provider is down.

export const APP_URL = 'https://swap4work.us';
export const NOTIFICATION_TEMPLATE = 'Notification';
export const MAX_ATTEMPTS = 3;

// A worker owns a claimed delivery for this long. Past it, the retry sweep may
// recover the row — but only decides retry-vs-hold from the send_state marker.
export const CLAIM_LEASE_MS = 5 * 60 * 1000;

// Rolling cooldown between two new-message emails for the same conversation and
// recipient. It is measured from the moment the provider accepted the previous
// email (the row's sent_at), not from a clock bucket, so two messages either
// side of a half-hour boundary are still 30 minutes apart.
export const MESSAGE_COOLDOWN_MS = 30 * 60 * 1000;

// How long the pre-dispatch ownership check waits for a duplicate row of the
// same event to become visible and be retired before it gives up and sends
// nothing. Two re-checks keep the added latency off the happy path.
const OWNERSHIP_SETTLE_MS = 900;
const OWNERSHIP_RECHECKS = 2;

// Legitimate sender identity shown in every email footer. Add the business's
// postal address here when it is confirmed — CAN-SPAM requires one.
export const SENDER_IDENTITY = 'Swap4Work · swap4work.us';

type Vars = Record<string, string | number | undefined>;

export type EmailCopy = {
  subject: string;
  preview: string;
  heading: string;
  body: string;
  cta_label: string;
};

// Which preference can suppress a delivery. Essential emails (a decision the
// member must make about a live exchange) can never be turned off.
const CATEGORIES: Record<string, string> = {
  agreement_confirmation: 'transactional_essential',
  cancellation_requested: 'transactional_essential',
  cancellation_decided: 'transactional_essential',
  exchange_completed: 'transactional_essential',
  negotiation_new: 'transactional_activity',
  counter_offer: 'transactional_activity',
  offer_accepted: 'transactional_activity',
  offer_declined: 'transactional_activity',
  message_new: 'transactional_activity',
  work_completed: 'transactional_activity',
  welcome: 'marketing_community',
  digest: 'marketing_digest',
  community: 'marketing_community',
};

// A provider refusal that means "not now", not "never". These are the only
// refusals retried automatically, because the provider told us it did not send.
const TRANSIENT_REFUSALS = new Set([
  'rate_limited',
  'rate_limit',
  'too_many_requests',
  'temporarily_unavailable',
  'provider_unavailable',
  'throttled',
  'try_again_later',
]);

export function emailCategory(eventType: string) {
  return CATEGORIES[eventType] || 'transactional_essential';
}

export function isMarketing(category: string) {
  return category === 'marketing_digest' || category === 'marketing_community';
}

// Stored preferences. An absent value means "on", so existing members get the
// documented defaults without any backfill.
export function emailPrefs(user: any) {
  const raw = user && typeof user.email_prefs === 'object' && user.email_prefs ? user.email_prefs : {};
  return {
    activity: raw.activity !== false,
    digest: raw.digest !== false,
    community: raw.community !== false,
  };
}

export function preferenceAllows(user: any, category: string) {
  const prefs = emailPrefs(user);
  if (category === 'transactional_activity') return prefs.activity;
  if (category === 'marketing_digest') return prefs.digest;
  if (category === 'marketing_community') return prefs.community;
  return true;
}

// Recipient is always re-read server-side from the related record's user id —
// never from a caller-supplied address.
export async function loadEmailRecipient(db: any, userId: string) {
  if (!userId) return { user: null, lang: 'en', reason: 'no_recipient' };
  const users = await db.User.filter({ id: userId });
  const user = users[0];
  if (!user || !user.email) return { user: null, lang: 'en', reason: 'no_recipient' };
  try {
    const mods = await db.ModerationStatus.filter({ user_id: userId });
    if (mods[0] && (mods[0].is_banned || mods[0].is_suspended)) {
      return { user: null, lang: 'en', reason: 'ineligible' };
    }
  } catch (e) {
    // Moderation lookup is best-effort; the account flags below still apply.
  }
  if (user.is_banned) return { user: null, lang: 'en', reason: 'ineligible' };
  return { user, lang: user.language === 'es' ? 'es' : 'en', reason: null };
}

const COPY: Record<string, { en: (v: Vars) => EmailCopy; es: (v: Vars) => EmailCopy }> = {
  negotiation_new: {
    en: (v) => ({
      subject: 'Someone is interested in your listing!',
      preview: 'A member started an exchange with you.',
      heading: 'Someone is interested in your listing!',
      body: v.offer
        ? `${v.name} proposed: "${v.offer}" in exchange for "${v.title}". Review the proposal and reply with what works for you.`
        : `${v.name} offered their ${v.offered_label || 'listing'} "${v.offered_title}" in exchange for "${v.title}". Review the offer and reply with what works for you.`,
      cta_label: 'Review the offer',
    }),
    es: (v) => ({
      subject: '¡Alguien está interesado en tu publicación!',
      preview: 'Un miembro inició un intercambio contigo.',
      heading: '¡Alguien está interesado en tu publicación!',
      body: v.offer
        ? `${v.name} propone: «${v.offer}» a cambio de «${v.title}». Revisa la propuesta y responde con lo que te funcione.`
        : `${v.name} ofreció su ${v.offered_label || 'publicación'} «${v.offered_title}» a cambio de «${v.title}». Revisa la oferta y responde con lo que te funcione.`,
      cta_label: 'Revisar la oferta',
    }),
  },
  counter_offer: {
    en: (v) => ({
      subject: 'New offer on your exchange',
      preview: 'A member sent a new offer.',
      heading: 'You have a new offer',
      body: `${v.name} offered ${v.hours} for "${v.title}". Open the conversation to accept, decline or answer with another offer.`,
      cta_label: 'Open the conversation',
    }),
    es: (v) => ({
      subject: 'Nueva oferta en tu intercambio',
      preview: 'Un miembro envió una nueva oferta.',
      heading: 'Tienes una nueva oferta',
      body: `${v.name} ofreció ${v.hours} por «${v.title}». Abre la conversación para aceptar, rechazar o responder con otra oferta.`,
      cta_label: 'Abrir la conversación',
    }),
  },
  offer_accepted: {
    en: (v) => ({
      subject: 'Your offer has been accepted!',
      preview: 'Confirm the agreement so the exchange can start.',
      heading: 'Your offer has been accepted!',
      body: `${v.name} accepted your offer for "${v.title}". Confirm the agreement so work can begin.`,
      cta_label: 'Confirm the agreement',
    }),
    es: (v) => ({
      subject: '¡Tu oferta fue aceptada!',
      preview: 'Confirma el acuerdo para que empiece el intercambio.',
      heading: '¡Tu oferta fue aceptada!',
      body: `${v.name} aceptó tu oferta por «${v.title}». Confirma el acuerdo para que el trabajo pueda comenzar.`,
      cta_label: 'Confirmar el acuerdo',
    }),
  },
  offer_declined: {
    en: (v) => ({
      subject: 'An update on your offer',
      preview: 'Your offer was declined.',
      heading: 'Your offer was declined',
      body: `${v.name} declined the exchange for "${v.title}". Your listing stays available, so you can keep browsing for other exchanges.`,
      cta_label: 'Browse listings',
    }),
    es: (v) => ({
      subject: 'Novedades sobre tu oferta',
      preview: 'Tu oferta fue rechazada.',
      heading: 'Tu oferta fue rechazada',
      body: `${v.name} rechazó el intercambio por «${v.title}». Tu publicación sigue disponible, así que puedes seguir explorando otros intercambios.`,
      cta_label: 'Explorar publicaciones',
    }),
  },
  message_new: {
    en: (v) => ({
      subject: 'You have a new message on Swap4Work',
      preview: 'A member replied in your exchange conversation.',
      heading: 'You have a new message',
      body: `${v.name} sent you a message about "${v.title}". For privacy, the message itself is only shown inside Swap4Work.`,
      cta_label: 'Read the message',
    }),
    es: (v) => ({
      subject: 'Tienes un mensaje nuevo en Swap4Work',
      preview: 'Un miembro respondió en tu conversación.',
      heading: 'Tienes un mensaje nuevo',
      body: `${v.name} te envió un mensaje sobre «${v.title}». Por privacidad, el mensaje solo se muestra dentro de Swap4Work.`,
      cta_label: 'Leer el mensaje',
    }),
  },
  agreement_confirmation: {
    en: (v) => ({
      subject: 'Your exchange is waiting for your confirmation',
      preview: 'Confirm the details so the exchange can start.',
      heading: 'Your exchange is waiting for your confirmation',
      body: `${v.name} confirmed the details of your exchange for "${v.title}". The agreement is waiting for your confirmation, and nothing starts until you both confirm.`,
      cta_label: 'Confirm the exchange',
    }),
    es: (v) => ({
      subject: 'Tu intercambio espera tu confirmación',
      preview: 'Confirma los detalles para que empiece el intercambio.',
      heading: 'Tu intercambio espera tu confirmación',
      body: `${v.name} confirmó los detalles de tu intercambio por «${v.title}». El acuerdo espera tu confirmación y nada comienza hasta que ambos confirmen.`,
      cta_label: 'Confirmar el intercambio',
    }),
  },
  cancellation_requested: {
    en: (v) => ({
      subject: 'A cancellation was requested',
      preview: 'Your decision is needed on a live exchange.',
      heading: 'A cancellation was requested',
      body: `${v.name} asked to cancel the exchange for "${v.title}". Review the request and approve or decline it so the agreement can move forward.`,
      cta_label: 'Review the request',
    }),
    es: (v) => ({
      subject: 'Se solicitó una cancelación',
      preview: 'Se necesita tu decisión en un intercambio activo.',
      heading: 'Se solicitó una cancelación',
      body: `${v.name} pidió cancelar el intercambio por «${v.title}». Revisa la solicitud y apruébala o recházala para que el acuerdo pueda continuar.`,
      cta_label: 'Revisar la solicitud',
    }),
  },
  cancellation_decided: {
    en: (v) => ({
      subject: v.outcome === 'approved' ? 'Cancellation approved' : 'Cancellation declined',
      preview: 'There is a decision on the cancellation request.',
      heading: v.outcome === 'approved' ? 'Cancellation approved' : 'Cancellation declined',
      body: v.outcome === 'approved'
        ? `The cancellation for "${v.title}" was approved by ${v.name}. The agreement is closed and your listing is available again.`
        : `The cancellation for "${v.title}" was declined by ${v.name}. The agreement continues as agreed.`,
      cta_label: 'Open the agreement',
    }),
    es: (v) => ({
      subject: v.outcome === 'approved' ? 'Cancelación aprobada' : 'Cancelación rechazada',
      preview: 'Hay una decisión sobre la solicitud de cancelación.',
      heading: v.outcome === 'approved' ? 'Cancelación aprobada' : 'Cancelación rechazada',
      body: v.outcome === 'approved'
        ? `${v.name} aprobó la cancelación de «${v.title}». El acuerdo quedó cerrado y tu publicación vuelve a estar disponible.`
        : `${v.name} rechazó la cancelación de «${v.title}». El acuerdo continúa según lo convenido.`,
      cta_label: 'Abrir el acuerdo',
    }),
  },
  work_completed: {
    en: (v) => ({
      subject: 'Work marked complete on your exchange',
      preview: 'Confirm the handover to finish the exchange.',
      heading: 'Work marked complete',
      body: `${v.name} marked the work on "${v.title}" as complete. Confirm the handover to finish the exchange.`,
      cta_label: 'Confirm handover',
    }),
    es: (v) => ({
      subject: 'Trabajo marcado como completado',
      preview: 'Confirma la entrega para terminar el intercambio.',
      heading: 'Trabajo marcado como completado',
      body: `${v.name} marcó el trabajo de «${v.title}» como completado. Confirma la entrega para terminar el intercambio.`,
      cta_label: 'Confirmar la entrega',
    }),
  },
  exchange_completed: {
    en: (v) => ({
      subject: 'Your exchange is complete!',
      preview: 'Both of you confirmed the handover.',
      heading: 'Your exchange is complete!',
      body: `Both of you confirmed the handover for "${v.title}". Thank you for keeping the community going. Take a moment to leave a review.`,
      cta_label: 'Leave a review',
    }),
    es: (v) => ({
      subject: '¡Tu intercambio está completo!',
      preview: 'Ambas partes confirmaron la entrega.',
      heading: '¡Tu intercambio está completo!',
      body: `Ambas partes confirmaron la entrega de «${v.title}». Gracias por hacer crecer la comunidad. Tómate un momento para dejar una reseña.`,
      cta_label: 'Dejar una reseña',
    }),
  },
};

export function emailCopy(lang: string, eventType: string, vars: Vars): EmailCopy | null {
  const entry = COPY[eventType];
  if (!entry) return null;
  const build = lang === 'es' ? entry.es : entry.en;
  return build(vars);
}

function providerCategory(category: string) {
  return isMarketing(category) ? 'marketing' : 'transactional';
}

// Footer chrome is localized too, so a Spanish member never sees an English
// sentence around a Spanish message.
function footerText(lang: string) {
  if (lang === 'es') {
    return {
      note: 'Recibes este correo por un intercambio o una conversación en Swap4Work.',
      settings: 'Administra tus preferencias de correo',
    };
  }
  return {
    note: 'You are receiving this email because of an exchange or conversation on Swap4Work.',
    settings: 'Manage your email preferences',
  };
}

export function newToken() {
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
}

function byCreated(a: any, b: any) {
  const x = String(a?.created_date || '');
  const y = String(b?.created_date || '');
  if (x !== y) return x < y ? -1 : 1;
  return String(a?.id || '') < String(b?.id || '') ? -1 : 1;
}

function pageRows(page: any) {
  return Array.isArray(page) ? page : (page?.items || []);
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Every row that belongs to one logical event. There should be exactly one, but
// a race can leave more, which is what the ownership checks below resolve.
async function rowsForKey(db: any, dedupeKey: string) {
  return pageRows(await db.EmailDelivery.filter({ dedupe_key: dedupeKey }));
}

// Deterministic owner: the earliest row wins, ties broken by id, so every
// worker that sees the same rows elects the same owner.
function canonicalOf(rows: any[]) {
  return rows.slice().sort(byCreated)[0];
}

function isRetired(row: any) {
  return row.status === 'skipped' && row.skip_reason === 'duplicate';
}

/**
 * Retires one duplicate row. Only a row nobody is working on is touched: a
 * claimed, sent or held row is left exactly as it is, and the caller then fails
 * closed instead of guessing.
 */
async function retireDuplicateRow(db: any, row: any) {
  if (!row || isRetired(row)) return false;
  if (row.status !== 'pending' && row.status !== 'failed') return false;
  const res = await db.EmailDelivery.updateMany(
    // Never retire a row that may already have reached the provider.
    { id: row.id, status: row.status, send_state: { $ne: 'dispatched' } },
    { $set: { status: 'skipped', outcome: 'suppressed', skip_reason: 'duplicate', hold_reason: null } }
  );
  return res.updated === 1;
}

/**
 * Pre-dispatch ownership gate. Confirms this row is the single owner of the
 * event immediately before the provider call, and returns false (send nothing)
 * when any other row for the same dedupe_key could still dispatch.
 *
 * This is convergence, not a database guarantee: Base44 cannot enforce one row
 * per dedupe_key, so a duplicate created by a racing worker that is still not
 * visible here cannot be detected.
 */
async function verifyEventOwnership(db: any, row: any) {
  for (let attempt = 0; attempt <= OWNERSHIP_RECHECKS; attempt += 1) {
    const rows = await rowsForKey(db, row.dedupe_key);
    // Same election basis as claimDelivery: retired duplicates do not compete.
    const active = rows.filter((r: any) => !isRetired(r));
    const canonical = canonicalOf(active);
    if (!canonical || canonical.id !== row.id) return false;
    const others = active.filter((r: any) => r.id !== row.id);
    if (others.length === 0) return true;
    // A duplicate is visible but still able to send: retire what is safe to
    // retire, then give the rest one settle window before giving up.
    for (const other of others) await retireDuplicateRow(db, other);
    if (attempt < OWNERSHIP_RECHECKS) await sleep(OWNERSHIP_SETTLE_MS);
  }
  return false;
}

/**
 * Atomically claims the delivery for one logical event.
 *
 * Returns { claimed: true, row } for the single worker that won, or
 * { claimed: false, reason } when the event is already handled, in flight,
 * held for review, or out of attempts.
 */
export async function claimDelivery(db: any, spec: {
  dedupeKey: string;
  userId: string;
  recipientEmail: string;
  eventType: string;
  category: string;
  language: string;
  relatedId?: string | null;
  relatedType?: string | null;
  payload?: Record<string, any>;
}) {
  const nowIso = new Date().toISOString();
  const rows = pageRows(await db.EmailDelivery.filter({ dedupe_key: spec.dedupeKey }));
  // Retired duplicates belong to the event but no longer represent it, so they
  // never decide the outcome of a later claim.
  const active = rows.filter((r: any) => !isRetired(r));

  if (active.some((r: any) => r.status === 'sent')) return { claimed: false, reason: 'duplicate' };
  if (active.some((r: any) => r.status === 'held')) return { claimed: false, reason: 'held' };
  if (active.some((r: any) => r.status === 'skipped')) return { claimed: false, reason: 'skipped' };
  if (active.some((r: any) => (r.attempts || 0) >= MAX_ATTEMPTS)) return { claimed: false, reason: 'max_attempts' };

  const processing = active.filter((r: any) => r.status === 'processing');
  const live = processing.find((r: any) => !r.claim_expires_at || r.claim_expires_at > nowIso);
  if (live) return { claimed: false, reason: 'in_flight' };
  // A stale claim that may already have reached the provider is ambiguous: it
  // waits for an administrator and is never claimed again.
  if (processing.some((r: any) => r.send_state === 'dispatched')) return { claimed: false, reason: 'ambiguous' };

  let row = canonicalOf(active);
  if (!row) {
    row = await db.EmailDelivery.create({
      dedupe_key: spec.dedupeKey,
      user_id: spec.userId,
      recipient_email: spec.recipientEmail,
      event_type: spec.eventType,
      category: spec.category,
      related_id: spec.relatedId ?? null,
      related_type: spec.relatedType ?? null,
      status: 'pending',
      send_state: 'none',
      attempts: 0,
      language: spec.language,
      payload: spec.payload ?? {},
    });
    // Two concurrent creates can produce two rows for one event (no unique
    // constraint exists). The earliest row owns the event; the loser retires.
    const owner = canonicalOf(await rowsForKey(db, spec.dedupeKey));
    if (owner && owner.id !== row.id) {
      await retireDuplicateRow(db, row);
      row = owner;
      if (row.status !== 'pending' && row.status !== 'failed') return { claimed: false, reason: 'duplicate' };
    }
  } else {
    // Rows other than the elected owner are duplicates of this event.
    for (const other of rows.filter((r: any) => r.id !== row.id)) await retireDuplicateRow(db, other);
  }

  // One conditional update acquires the claim: it only matches the status this
  // worker observed, so of two workers racing for the same row exactly one gets
  // `updated: 1`. The winner receives a fresh token that identifies it as the
  // owner for every later write; the loser owns nothing and must stop.
  const observedStatus = row.status;
  const token = newToken();
  const claimedAt = new Date().toISOString();
  const expiresAt = new Date(Date.now() + CLAIM_LEASE_MS).toISOString();
  const claimQuery: Record<string, any> = {
    id: row.id,
    status: observedStatus,
    // A row that already reached the provider is ambiguous, never re-claimable.
    send_state: { $ne: 'dispatched' },
  };
  // Taking over an abandoned claim is only allowed once its lease has expired,
  // so a live worker's claim can never be stolen from under it.
  if (observedStatus === 'processing') claimQuery.claim_expires_at = { $lt: nowIso };

  const claim = await db.EmailDelivery.updateMany(claimQuery, {
    $set: {
      status: 'processing',
      send_state: 'claimed',
      claim_token: token,
      claimed_at: claimedAt,
      claim_expires_at: expiresAt,
      last_attempt_at: nowIso,
      skip_reason: null,
    },
    $inc: { attempts: 1 },
  });
  if (claim.updated !== 1) return { claimed: false, reason: 'lost_claim' };
  return {
    claimed: true,
    row: {
      ...row,
      status: 'processing',
      send_state: 'claimed',
      claim_token: token,
      claimed_at: claimedAt,
      claim_expires_at: expiresAt,
      attempts: (row.attempts || 0) + 1,
    },
  };
}

/**
 * The pre-dispatch ownership gate, written immediately before the provider call.
 *
 * The marker is only accepted when this worker still owns the row: same id, the
 * same claim token it was given at claim time, still `processing` (so the row is
 * still eligible for dispatch), a lease that has not expired, and no earlier
 * dispatch marker. The check and the write are one conditional update, so a
 * worker whose claim was replaced can never mark the row as dispatched.
 *
 * Returns false when ownership could not be confirmed — the caller must then
 * send nothing.
 */
export async function markDispatched(db: any, row: any) {
  if (!row?.id || !row?.claim_token) return false;
  const res = await db.EmailDelivery.updateMany(
    {
      id: row.id,
      status: 'processing',
      claim_token: row.claim_token,
      claim_expires_at: { $gt: new Date().toISOString() },
      send_state: { $ne: 'dispatched' },
    },
    { $set: { send_state: 'dispatched', send_started_at: new Date().toISOString() } }
  );
  return res.updated === 1;
}

/**
 * Every write that ends a claim is guarded by the id, the `processing` status and
 * the claim token the worker was given. A worker whose lease expired and whose
 * row was reclaimed (or recovered) by someone else therefore matches no row, its
 * update changes nothing, and it must stop — it can never overwrite the newer
 * owner's status, timestamps, attempt count or error details.
 *
 * The lease itself is deliberately not re-required here: a provider call that ran
 * past the lease still holds the token, and recording its real outcome is better
 * than losing it. Only a replaced token or a moved status ends ownership.
 */
function finishQuery(row: any) {
  return { id: row.id, status: 'processing', claim_token: row.claim_token };
}

export async function finishSent(db: any, row: any) {
  if (!row?.id || !row?.claim_token) return false;
  const res = await db.EmailDelivery.updateMany(finishQuery(row), {
    $set: {
      status: 'sent',
      outcome: 'delivered',
      sent_at: new Date().toISOString(),
      skip_reason: null,
      error_code: null,
      error_message: null,
      hold_reason: null,
    },
    $unset: { claim_token: '', claim_expires_at: '' },
  });
  return res.updated === 1;
}

export async function finishSkipped(db: any, row: any, reason: string, outcome = 'permanent') {
  if (!row?.id || !row?.claim_token) return false;
  const res = await db.EmailDelivery.updateMany(finishQuery(row), {
    $set: { status: 'skipped', outcome, skip_reason: reason, hold_reason: null },
    $unset: { claim_token: '', claim_expires_at: '' },
  });
  return res.updated === 1;
}

export async function finishRetryable(db: any, row: any, errorCode: string, errorMessage: string) {
  if (!row?.id || !row?.claim_token) return false;
  const res = await db.EmailDelivery.updateMany(finishQuery(row), {
    $set: {
      status: 'failed',
      outcome: 'retryable',
      error_code: String(errorCode || 'error').slice(0, 60),
      error_message: String(errorMessage || '').slice(0, 300),
    },
    $unset: { claim_token: '', claim_expires_at: '' },
  });
  return res.updated === 1;
}

/**
 * The provider call threw: it may or may not have accepted the message. The row
 * is held for an administrator and is never resent automatically. The hold is
 * only written by the worker that still owns the claim.
 */
export async function finishAmbiguous(db: any, row: any, err: any, holdReason: string) {
  if (!row?.id || !row?.claim_token) return false;
  const res = await db.EmailDelivery.updateMany(finishQuery(row), {
    $set: {
      status: 'held',
      outcome: 'ambiguous',
      hold_reason: holdReason,
      error_code: String(err?.name || 'error').slice(0, 60),
      error_message: String(err?.message || err || '').slice(0, 300),
    },
    $unset: { claim_token: '', claim_expires_at: '' },
  });
  return res.updated === 1;
}

/**
 * Turns a provider response into a final state.
 * success:false means the provider did not send, so it is safe to classify.
 */
export async function recordProviderResult(db: any, row: any, res: any) {
  // The outcome is only recorded by the worker that still owns the claim. When
  // the guarded write matches no row the claim is gone (expired lease reclaimed,
  // or the row already moved on), so the newer state is left untouched and the
  // late result is reported as lost ownership rather than as a send.
  const lost = { status: 'skipped', reason: 'lost_claim' };
  if (res && res.success === false) {
    const reason = String(res.reason || 'refused');
    if (TRANSIENT_REFUSALS.has(reason)) {
      const recorded = await finishRetryable(db, row, reason, `provider declined: ${reason}`);
      return recorded ? { status: 'failed', reason } : lost;
    }
    const recorded = await finishSkipped(db, row, reason, 'permanent');
    return recorded ? { status: 'skipped', reason } : lost;
  }
  const recorded = await finishSent(db, row);
  return recorded ? { status: 'sent' } : lost;
}

/**
 * Recovers rows whose worker stopped holding a live lease.
 *   - never dispatched  -> definitely not sent, safe to retry
 *   - dispatched        -> may have been accepted, held for review
 */
export async function recoverStaleClaims(db: any, limit = 25) {
  const nowIso = new Date().toISOString();
  const page = await db.EmailDelivery.filter(
    { status: 'processing', claim_expires_at: { $lt: nowIso } },
    { sort: 'claim_expires_at', limit }
  );
  let requeued = 0;
  let held = 0;
  for (const row of pageRows(page)) {
    const dispatched = row.send_state === 'dispatched';
    // Recovery is itself a conditional write against the claim it observed: the
    // same status, the same token and the same dispatch marker, with the lease
    // still expired at write time. A row that was reclaimed or advanced since the
    // read therefore matches nothing and keeps its newer claim untouched.
    const recoveryQuery: Record<string, any> = {
      id: row.id,
      status: 'processing',
      claim_expires_at: { $lt: nowIso },
      send_state: row.send_state || { $exists: false },
    };
    if (row.claim_token) recoveryQuery.claim_token = row.claim_token;
    const res = await db.EmailDelivery.updateMany(
      recoveryQuery,
      dispatched
        ? {
            $set: {
              status: 'held',
              outcome: 'ambiguous',
              hold_reason: 'stale_claim_after_send',
              error_code: 'stale_claim',
            },
            $unset: { claim_token: '', claim_expires_at: '' },
          }
        : {
            $set: {
              status: 'failed',
              outcome: 'retryable',
              error_code: 'stale_claim',
              error_message: 'worker stopped before the provider call',
            },
            $unset: { claim_token: '', claim_expires_at: '' },
          }
    );
    if (res.updated === 1) {
      if (dispatched) held += 1;
      else requeued += 1;
    }
  }
  return { requeued, held };
}

/**
 * Claim + send + record for any template. The recipient and their preference
 * are re-read immediately before the claim, so a change saved during a long
 * batch is honoured for every member not yet processed.
 */
export async function deliverTemplate(base44: any, spec: {
  dedupeKey: string;
  userId: string;
  eventType: string;
  category?: string;
  templateName: string;
  variables: Record<string, any>;
  relatedId?: string | null;
  relatedType?: string | null;
  payload?: Record<string, any>;
  recipient?: any;
  // Optional gate run after the claim and immediately before the dispatch
  // marker. Returning false releases the claim without sending.
  beforeDispatch?: (row: any) => Promise<boolean>;
}) {
  // Email is best-effort: a delivery problem must never break the member's
  // action, so every failure here is returned, never thrown.
  try {
  const db = base44.asServiceRole.entities;
  const category = spec.category || emailCategory(spec.eventType);

  let recipient = spec.recipient;
  if (!recipient) {
    const loaded = await loadEmailRecipient(db, spec.userId);
    if (!loaded.user) return { status: 'skipped', reason: loaded.reason };
    recipient = loaded.user;
  }
  if (!preferenceAllows(recipient, category)) return { status: 'skipped', reason: 'preference' };

  const lang = recipient.language === 'es' ? 'es' : 'en';
  const claim = await claimDelivery(db, {
    dedupeKey: spec.dedupeKey,
    userId: spec.userId,
    recipientEmail: recipient.email,
    eventType: spec.eventType,
    category,
    language: lang,
    relatedId: spec.relatedId ?? null,
    relatedType: spec.relatedType ?? null,
    payload: spec.payload ?? {},
  });
  if (!claim.claimed) return { status: 'skipped', reason: claim.reason };
  const row = claim.row;

  // The caller's own gate (used by the message cooldown). It runs after the
  // claim and before the dispatch marker, so a second worker that also claimed
  // the same event releases its claim instead of sending a second email.
  if (spec.beforeDispatch && !(await spec.beforeDispatch(row))) {
    await finishSkipped(db, row, 'cooldown', 'suppressed');
    return { status: 'skipped', reason: 'cooldown' };
  }

  // Ownership is confirmed immediately before dispatch. If another row for the
  // same event could still send, nothing is sent here and the claim is released
  // as retryable — it never becomes a second email.
  if (!(await verifyEventOwnership(db, row))) {
    await finishRetryable(db, row, 'ownership_unconfirmed', 'another delivery row for this event could still send');
    return { status: 'failed', reason: 'ownership_unconfirmed' };
  }
  if (!(await markDispatched(db, row))) return { status: 'skipped', reason: 'lost_claim' };

  let res;
  try {
    res = await base44.asServiceRole.integrations.Core.SendEmail({
      to: recipient.email,
      template_name: spec.templateName,
      category: providerCategory(category),
      variables: spec.variables,
    });
  } catch (err) {
    // Ambiguous outcome: held for an administrator, never resent automatically —
    // and only when this worker still owns the claim.
    const recorded = await finishAmbiguous(db, row, err, 'provider_outcome_unknown');
    if (!recorded) return { status: 'skipped', reason: 'lost_claim', delivery_id: row.id };
    return { status: 'held', reason: 'provider_outcome_unknown', delivery_id: row.id };
  }
  const result = await recordProviderResult(db, row, res);
  return { ...result, delivery_id: row.id };
  } catch (err) {
    return { status: 'failed', reason: 'exception' };
  }
}

function notificationVariables(copy: EmailCopy, linkPath: string, lang: string) {
  const footer = footerText(lang);
  return {
    subject: copy.subject,
    preview_text: copy.preview,
    heading: copy.heading,
    body: copy.body,
    cta_label: copy.cta_label,
    cta_url: `${APP_URL}${linkPath}`,
    settings_url: `${APP_URL}/profile`,
    footer_note: footer.note,
    footer_settings_label: footer.settings,
    footer_identity: SENDER_IDENTITY,
  };
}

/**
 * Sends one transactional email for one logical event, through the ledger.
 * Never throws. Returns { status, reason }.
 */
export async function sendEventEmail(base44: any, opts: {
  eventType: string;
  userId: string;
  dedupeKey: string;
  linkPath: string;
  relatedId?: string | null;
  relatedType?: string | null;
  vars?: Vars;
  beforeDispatch?: (row: any) => Promise<boolean>;
}) {
  const { eventType, userId, dedupeKey, linkPath, relatedId = null, relatedType = null, vars = {} } = opts;
  if (!eventType || !userId || !dedupeKey) return { status: 'skipped', reason: 'invalid_event' };

  try {
  const db = base44.asServiceRole.entities;
  const category = emailCategory(eventType);

  const { user, lang, reason } = await loadEmailRecipient(db, userId);
  if (!user) return { status: 'skipped', reason };
  if (!preferenceAllows(user, category)) return { status: 'skipped', reason: 'preference' };

  const copy = emailCopy(lang, eventType, vars);
  if (!copy) return { status: 'skipped', reason: 'no_template' };

  return deliverTemplate(base44, {
    dedupeKey,
    userId,
    eventType,
    category,
    templateName: NOTIFICATION_TEMPLATE,
    variables: notificationVariables(copy, linkPath, lang),
    relatedId,
    relatedType,
    recipient: user,
    beforeDispatch: opts.beforeDispatch,
    // Stored so a retry can resend the same words without re-reading the event.
    payload: { copy, linkPath },
  });
  } catch (err) {
    return { status: 'failed', reason: 'exception' };
  }
}

function earlierRow(a: any, b: any) {
  return byCreated(a, b) < 0;
}

/**
 * Rolling cooldown for new-message emails, scoped to one conversation AND one
 * recipient. Returns true when a message email must not be dispatched now.
 *
 * Only evidence that a message email really went out — or may have gone out —
 * blocks a new one:
 *   - sent within the last MESSAGE_COOLDOWN_MS (measured from the provider's
 *     acceptance, sent_at), so a message on either side of a half-hour boundary
 *     is still 30 minutes apart;
 *   - held (the provider may have accepted it but the result is unknown): never
 *     duplicated inside the same window, and never treated as a success;
 *   - a live claim by another worker (in flight right now).
 * A definite failure (failed / skipped rows) never blocks, so a legitimate retry
 * or a later message can still be delivered.
 *
 * When `mine` is the row this worker just claimed, another in-flight or pending
 * row only blocks if it is earlier in the deterministic order, so of two workers
 * racing on the same event exactly one proceeds.
 */
export async function messageCooldownActive(db: any, opts: {
  threadId: string;
  recipientId: string;
  mine?: any;
}) {
  const { threadId, recipientId, mine = null } = opts;
  // No conversation or no recipient means no message email at all.
  if (!threadId || !recipientId) return true;

  const nowIso = new Date().toISOString();
  const since = new Date(Date.now() - MESSAGE_COOLDOWN_MS).toISOString();
  const pendingSince = new Date(Date.now() - CLAIM_LEASE_MS).toISOString();

  const page = await db.EmailDelivery.filter(
    {
      related_id: threadId,
      user_id: recipientId,
      event_type: 'message_new',
      status: { $in: ['sent', 'held', 'processing', 'pending'] },
    },
    { sort: '-created_date', limit: 20 }
  );

  for (const row of pageRows(page)) {
    if (mine && row.id === mine.id) continue;

    if (row.status === 'sent') {
      if (row.sent_at && row.sent_at > since) return true;
      continue;
    }
    if (row.status === 'held') {
      const at = row.send_started_at || row.last_attempt_at || row.claimed_at || row.created_date;
      if (!at || at > since) return true;
      continue;
    }
    if (row.status === 'processing') {
      const live = row.claim_expires_at && row.claim_expires_at > nowIso;
      if (live && (!mine || earlierRow(row, mine))) return true;
      continue;
    }
    if (row.status === 'pending') {
      if (row.created_date > pendingSince && (!mine || earlierRow(row, mine))) return true;
    }
  }
  return false;
}

/**
 * Sends the new-message email for one conversation and recipient under the
 * rolling cooldown. Message text is never included — the copy only names the
 * sender and the listing.
 *
 * The ledger's dedupe key keeps the half-hour bucket purely as an identity for
 * the atomic claim, so two messages racing inside the same window still collapse
 * into one row. Eligibility is decided by the rolling cooldown, not by the
 * bucket, so a legitimate send is never suppressed by a bucket an earlier email
 * already used.
 */
export async function sendMessageEmail(base44: any, opts: {
  threadId: string | null;
  recipientId: string;
  linkPath: string;
  relatedType: string;
  vars: Vars;
}) {
  const { threadId, recipientId, linkPath, relatedType, vars } = opts;
  if (!threadId || !recipientId) return { status: 'skipped', reason: 'no_thread' };

  try {
    const db = base44.asServiceRole.entities;
    if (await messageCooldownActive(db, { threadId, recipientId })) {
      return { status: 'skipped', reason: 'cooldown' };
    }

    const bucket = Math.floor(Date.now() / MESSAGE_COOLDOWN_MS);
    return await sendEventEmail(base44, {
      eventType: 'message_new',
      userId: recipientId,
      dedupeKey: `message_new:${threadId}:${recipientId}:${bucket}`,
      linkPath,
      relatedId: threadId,
      relatedType,
      vars,
      // Re-checked after the claim and immediately before the dispatch marker:
      // a second worker that claimed its own row in the same instant sees the
      // earlier row here and releases its claim instead of sending. The gate
      // answers "may we dispatch?", so the cooldown's "blocked" answer inverts.
      beforeDispatch: async (row) =>
        !(await messageCooldownActive(db, { threadId, recipientId, mine: row })),
    });
  } catch (err) {
    return { status: 'failed', reason: 'exception' };
  }
}

/**
 * Re-sends one retryable ledger row from its stored payload. The row is claimed
 * atomically, so two overlapping retry sweeps can never send it twice.
 */
export async function retryDelivery(base44: any, row: any) {
  try {
  const db = base44.asServiceRole.entities;
  if (!row || row.status !== 'failed' || row.outcome !== 'retryable') {
    return { status: 'skipped', reason: 'not_retryable' };
  }
  if ((row.attempts || 0) >= MAX_ATTEMPTS) return { status: 'skipped', reason: 'max_attempts' };
  if (!row.recipient_email) return { status: 'skipped', reason: 'invalid_payload' };

  const payload = row.payload || {};
  const hasCopy = Boolean(payload.copy && payload.linkPath);
  const hasTemplate = Boolean(payload.template && payload.template.name);
  if (!hasCopy && !hasTemplate) return { status: 'skipped', reason: 'invalid_payload' };

  // The recipient's current preference still wins over an older failure.
  const loaded = await loadEmailRecipient(db, row.user_id);
  if (!loaded.user) return { status: 'skipped', reason: loaded.reason };
  if (!preferenceAllows(loaded.user, row.category)) {
    // Conditional, never a bare write by id: a row another worker has since
    // claimed or finished keeps its newer state.
    await db.EmailDelivery.updateMany(
      { id: row.id, status: 'failed', outcome: 'retryable' },
      { $set: { status: 'skipped', outcome: 'suppressed', skip_reason: 'preference' } }
    );
    return { status: 'skipped', reason: 'preference' };
  }

  // Same conditional acquisition as a first claim: only the worker that flips
  // `failed/retryable` to `processing` owns the retry, and it receives the token
  // every later write is guarded by.
  const nowIso = new Date().toISOString();
  const token = newToken();
  const claimedAt = new Date().toISOString();
  const expiresAt = new Date(Date.now() + CLAIM_LEASE_MS).toISOString();
  const claim = await db.EmailDelivery.updateMany(
    {
      id: row.id,
      status: 'failed',
      outcome: 'retryable',
      send_state: { $ne: 'dispatched' },
    },
    {
      $set: {
        status: 'processing',
        send_state: 'claimed',
        claim_token: token,
        claimed_at: claimedAt,
        claim_expires_at: expiresAt,
        last_attempt_at: nowIso,
      },
      $inc: { attempts: 1 },
    }
  );
  if (claim.updated !== 1) return { status: 'skipped', reason: 'not_claimed' };
  const claimed = {
    ...row,
    status: 'processing',
    send_state: 'claimed',
    claim_token: token,
    claimed_at: claimedAt,
    claim_expires_at: expiresAt,
    attempts: (row.attempts || 0) + 1,
  };

  if (!(await verifyEventOwnership(db, claimed))) {
    await finishRetryable(db, claimed, 'ownership_unconfirmed', 'another delivery row for this event could still send');
    return { status: 'failed', reason: 'ownership_unconfirmed' };
  }
  if (!(await markDispatched(db, claimed))) return { status: 'skipped', reason: 'lost_claim' };

  let res;
  try {
    res = hasCopy
      ? await base44.asServiceRole.integrations.Core.SendEmail({
          to: row.recipient_email,
          template_name: NOTIFICATION_TEMPLATE,
          category: providerCategory(row.category),
          variables: notificationVariables(payload.copy, payload.linkPath, row.language === 'es' ? 'es' : 'en'),
        })
      : await base44.asServiceRole.integrations.Core.SendEmail({
          to: row.recipient_email,
          template_name: payload.template.name,
          category: providerCategory(row.category),
          variables: payload.template.variables || {},
        });
  } catch (err) {
    const recorded = await finishAmbiguous(db, claimed, err, 'provider_outcome_unknown');
    if (!recorded) return { status: 'skipped', reason: 'lost_claim' };
    return { status: 'held', reason: 'provider_outcome_unknown' };
  }
  return recordProviderResult(db, claimed, res);
  } catch (err) {
    return { status: 'failed', reason: 'exception' };
  }
}