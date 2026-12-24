// Transactional email delivery for Swap4Work.
//
// Every send is recorded in the EmailDelivery ledger before the provider call,
// keyed by a dedupe_key that identifies ONE logical event. A repeated event, a
// retry or a double-submitted action therefore can never produce a second
// email: the ledger row is the single owner of that delivery.
//
// Email is always best-effort. A failure is recorded and returned, never
// thrown, so the member's action (negotiation, message, handover) always
// succeeds even when the provider is down.

export const APP_URL = 'https://swap4work.us';
export const NOTIFICATION_TEMPLATE = 'Notification';
export const MAX_ATTEMPTS = 3;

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
      preview: 'Confirm the details so work can begin.',
      heading: 'Your exchange is waiting for your confirmation',
      body: `Confirm the details of your exchange for "${v.title}" with ${v.name} so the work can begin. Both of you need to confirm before the agreement starts.`,
      cta_label: 'Confirm the exchange',
    }),
    es: (v) => ({
      subject: 'Tu intercambio espera tu confirmación',
      preview: 'Confirma los detalles para que empiece el trabajo.',
      heading: 'Tu intercambio espera tu confirmación',
      body: `Confirma los detalles de tu intercambio por «${v.title}» con ${v.name} para que el trabajo pueda comenzar. Ambos deben confirmar antes de que inicie el acuerdo.`,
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

async function providerSend(base44: any, to: string, copy: EmailCopy, linkPath: string, category: string, lang: string) {
  const footer = footerText(lang);
  return base44.asServiceRole.integrations.Core.SendEmail({
    to,
    template_name: NOTIFICATION_TEMPLATE,
    category: providerCategory(category),
    variables: {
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
    },
  });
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
  dryRun?: boolean;
}) {
  const { eventType, userId, dedupeKey, linkPath, relatedId = null, relatedType = null, vars = {}, dryRun = false } = opts;
  if (!eventType || !userId || !dedupeKey) return { status: 'skipped', reason: 'invalid_event' };

  const db = base44.asServiceRole.entities;
  const category = emailCategory(eventType);

  try {
    const { user, lang, reason } = await loadEmailRecipient(db, userId);
    if (!user) return { status: 'skipped', reason };
    if (!preferenceAllows(user, category)) return { status: 'skipped', reason: 'preference' };

    const existingRows = await db.EmailDelivery.filter({ dedupe_key: dedupeKey });
    const existing = existingRows[0];
    if (existing && existing.status === 'sent') return { status: 'skipped', reason: 'duplicate' };
    if (existing && (existing.attempts || 0) >= MAX_ATTEMPTS) return { status: 'skipped', reason: 'max_attempts' };

    const copy = emailCopy(lang, eventType, vars);
    if (!copy) return { status: 'skipped', reason: 'no_template' };

    const now = new Date().toISOString();
    const row = {
      dedupe_key: dedupeKey,
      user_id: userId,
      recipient_email: user.email,
      event_type: eventType,
      category,
      related_id: relatedId,
      related_type: relatedType,
      status: 'failed',
      attempts: (existing?.attempts || 0) + 1,
      last_attempt_at: now,
      language: lang,
      payload: { copy, linkPath },
    };
    const delivery = existing
      ? await db.EmailDelivery.update(existing.id, row)
      : await db.EmailDelivery.create(row);

    if (dryRun) {
      await db.EmailDelivery.update(delivery.id, { status: 'skipped', skip_reason: 'dry_run' });
      return { status: 'skipped', reason: 'dry_run', delivery_id: delivery.id };
    }

    const res = await providerSend(base44, user.email, copy, linkPath, category, lang);
    if (res && res.success === false) {
      const skipReason = res.reason || 'refused';
      await db.EmailDelivery.update(delivery.id, { status: 'skipped', skip_reason: skipReason });
      return { status: 'skipped', reason: skipReason, delivery_id: delivery.id };
    }
    await db.EmailDelivery.update(delivery.id, { status: 'sent', sent_at: new Date().toISOString(), skip_reason: null, error_code: null, error_message: null });
    return { status: 'sent', delivery_id: delivery.id };
  } catch (err) {
    // The provider or ledger failed. Record what we can and let the caller go on.
    try {
      const rows = await db.EmailDelivery.filter({ dedupe_key: dedupeKey });
      if (rows[0]) {
        await db.EmailDelivery.update(rows[0].id, {
          status: 'failed',
          error_code: String(err?.name || 'error').slice(0, 60),
          error_message: String(err?.message || err).slice(0, 300),
          last_attempt_at: new Date().toISOString(),
        });
      }
    } catch (e) {
      // Nothing else to do — email must never break the member's action.
    }
    return { status: 'failed', reason: 'send_error' };
  }
}

/**
 * Re-sends one failed ledger row from its stored payload. Used by the retry
 * sweep; the row's dedupe_key still owns the delivery, so this can never add a
 * second email for the same event.
 */
export async function retryDelivery(base44: any, row: any) {
  const db = base44.asServiceRole.entities;
  const copy = row?.payload?.copy;
  const linkPath = row?.payload?.linkPath;
  if (!copy || !linkPath || !row?.recipient_email) return { status: 'skipped', reason: 'invalid_payload' };
  if (row.status === 'sent') return { status: 'skipped', reason: 'duplicate' };
  if ((row.attempts || 0) >= MAX_ATTEMPTS) return { status: 'skipped', reason: 'max_attempts' };

  const now = new Date().toISOString();
  await db.EmailDelivery.update(row.id, { attempts: (row.attempts || 0) + 1, last_attempt_at: now });
  try {
    const res = await providerSend(base44, row.recipient_email, copy, linkPath, row.category, row.language === 'es' ? 'es' : 'en');
    if (res && res.success === false) {
      const skipReason = res.reason || 'refused';
      await db.EmailDelivery.update(row.id, { status: 'skipped', skip_reason: skipReason });
      return { status: 'skipped', reason: skipReason };
    }
    await db.EmailDelivery.update(row.id, { status: 'sent', sent_at: new Date().toISOString(), skip_reason: null, error_code: null, error_message: null });
    return { status: 'sent' };
  } catch (err) {
    await db.EmailDelivery.update(row.id, {
      status: 'failed',
      error_code: String(err?.name || 'error').slice(0, 60),
      error_message: String(err?.message || err).slice(0, 300),
    });
    return { status: 'failed', reason: 'send_error' };
  }
}