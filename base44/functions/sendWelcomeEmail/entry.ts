import { createClientFromRequest } from 'npm:@base44/sdk@0.8.54';
import { APP_URL, SENDER_IDENTITY, emailPrefs } from '../../shared/email.ts';
import { legacyPublicName } from '../../shared/displayName.ts';

// One welcome email per new member, right after their first successful sign-in
// (the app_user_auth signup event, i.e. after the account is verified).
//
// Called only by the welcome workflow, which runs as the app admin, so the
// function refuses anyone who is not an admin. The `welcome:<userId>` ledger key
// is the once-ever lock: repeated logins, profile updates or a re-run of the
// workflow can never send a second welcome. Accounts older than a week are
// refused so the email is never sent retroactively to existing members.

const NEW_ACCOUNT_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

function copy(lang: string, firstName: string) {
  if (lang === 'es') {
    return {
      subject: 'Bienvenido a Swap4Work',
      preview: 'Tu comunidad local de intercambios empieza aquí.',
      heading: `¡Bienvenido, ${firstName}!`,
      intro: 'Swap4Work es un mercado local donde los artículos se intercambian por habilidades y tiempo, sin pagos de por medio. Lo que sabes hacer es lo que te permite participar.',
      step1: '1. Completa tu perfil: tu zona y tus habilidades ayudan a que te encuentren.',
      step2: '2. Explora artículos y servicios publicados cerca de ti.',
      step3: '3. Cuando algo te interese, propón un intercambio y acuerden los detalles.',
      closing: 'Cada intercambio se apoya en la confianza de la comunidad: acuerdos claros, entregas confirmadas y reseñas honestas. Gracias por ser parte.',
      cta_label: 'Completar mi perfil',
    };
  }
  return {
    subject: 'Welcome to Swap4Work',
    preview: 'Your local exchange community starts here.',
    heading: `Welcome, ${firstName}!`,
    intro: 'Swap4Work is a local marketplace where items are exchanged for skills and time, with no payments involved. What you know how to do is what lets you take part.',
    step1: '1. Complete your profile: your area and your skills help neighbours find you.',
    step2: '2. Browse the items and services people have listed near you.',
    step3: '3. When something interests you, propose an exchange and agree on the details.',
    closing: 'Every exchange runs on community trust: clear agreements, confirmed handovers and honest reviews. Thank you for being part of it.',
    cta_label: 'Complete my profile',
  };
}

export default async function (req) {
  try {
    const base44 = createClientFromRequest(req);
    const caller = await base44.auth.me().catch((e) => (e.status === 401 ? null : Promise.reject(e)));
    if (!caller) return Response.json({ error: 'Unauthorized' }, { status: 401 });
    if (caller.role !== 'admin') return Response.json({ error: 'Forbidden' }, { status: 403 });

    const body = await req.json().catch(() => ({}));
    const userId = String(body.user_id || '');
    if (!userId) return Response.json({ error: 'user_id is required' }, { status: 400 });

    const db = base44.asServiceRole.entities;
    const rows = await db.User.filter({ id: userId });
    const member = rows[0];
    if (!member || !member.email) return Response.json({ success: true, skipped: 'no_recipient' });

    const created = member.created_date ? new Date(member.created_date).getTime() : 0;
    if (!created || Date.now() - created > NEW_ACCOUNT_WINDOW_MS) {
      return Response.json({ success: true, skipped: 'not_a_new_account' });
    }
    if (!emailPrefs(member).community) {
      return Response.json({ success: true, skipped: 'preference' });
    }

    const dedupeKey = `welcome:${userId}`;
    const prior = await db.EmailDelivery.filter({ dedupe_key: dedupeKey });
    if (prior[0] && prior[0].status === 'sent') {
      return Response.json({ success: true, skipped: 'duplicate' });
    }
    if (prior[0] && (prior[0].attempts || 0) >= 3) {
      return Response.json({ success: true, skipped: 'max_attempts' });
    }

    const lang = member.language === 'es' ? 'es' : 'en';
    const publicName = legacyPublicName(member.display_name || member.full_name) || '';
    const firstName = String(member.display_name || member.full_name || '').trim().split(/\s+/)[0] || '';
    const text = copy(lang, firstName);
    const now = new Date().toISOString();

    const row = {
      dedupe_key: dedupeKey,
      user_id: userId,
      recipient_email: member.email,
      event_type: 'welcome',
      category: 'marketing_community',
      related_id: userId,
      related_type: 'user',
      status: 'failed',
      attempts: (prior[0]?.attempts || 0) + 1,
      last_attempt_at: now,
      language: lang,
      payload: { public_name: publicName },
    };
    const delivery = prior[0]
      ? await db.EmailDelivery.update(prior[0].id, row)
      : await db.EmailDelivery.create(row);

    try {
      const res = await base44.asServiceRole.integrations.Core.SendEmail({
        to: member.email,
        template_name: 'Welcome',
        category: 'marketing',
        variables: {
          subject: text.subject,
          preview_text: text.preview,
          heading: text.heading,
          intro: text.intro,
          step1: text.step1,
          step2: text.step2,
          step3: text.step3,
          closing: text.closing,
          cta_label: text.cta_label,
          cta_url: `${APP_URL}/completeprofile`,
          settings_url: `${APP_URL}/profile`,
          footer_note: lang === 'es'
            ? 'Recibes este correo porque te uniste a Swap4Work.'
            : 'You are receiving this email because you joined Swap4Work.',
          footer_settings_label: lang === 'es' ? 'Preferencias de correo' : 'Email preferences',
          footer_unsubscribe_label: lang === 'es'
            ? 'Darte de baja de los correos de la comunidad'
            : 'Unsubscribe from community emails',
          footer_identity: SENDER_IDENTITY,
        },
      });
      if (res && res.success === false) {
        await db.EmailDelivery.update(delivery.id, { status: 'skipped', skip_reason: res.reason || 'refused' });
        return Response.json({ success: true, skipped: res.reason || 'refused' });
      }
      await db.EmailDelivery.update(delivery.id, { status: 'sent', sent_at: new Date().toISOString() });
      return Response.json({ success: true, sent: true });
    } catch (err) {
      await db.EmailDelivery.update(delivery.id, {
        status: 'failed',
        error_code: String(err?.name || 'error').slice(0, 60),
        error_message: String(err?.message || err).slice(0, 300),
      });
      return Response.json({ success: false, error: 'send_failed' });
    }
  } catch (err) {
    return Response.json({ error: err.message }, { status: 500 });
  }
}