import { createClientFromRequest } from 'npm:@base44/sdk@0.8.54';
import { APP_URL, SENDER_IDENTITY, emailPrefs } from '../../shared/email.ts';

// Occasional community announcements (features, community news, platform
// improvements). Deliberately small and administrator-only:
//
//  - only an admin can send, and the message is written by that admin (no
//    automatic metrics, testimonials or invented activity);
//  - every send is one recipient at a time, so no member ever sees another
//    member's address;
//  - it respects the community preference and the platform unsubscribe list,
//    and it is never used for transactional content;
//  - `dry_run` returns just the recipient count so the admin sees the reach and
//    the credit cost before sending anything;
//  - the announcement key locks each member to one copy of the same message.

const MAX_RECIPIENTS = 250;

function dayKey(date = new Date()) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit' }).format(date);
}

function slug(text: string) {
  return String(text || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'announcement';
}

export default async function (req) {
  try {
    const base44 = createClientFromRequest(req);
    const caller = await base44.auth.me().catch((e) => (e.status === 401 ? null : Promise.reject(e)));
    if (!caller) return Response.json({ error: 'Unauthorized' }, { status: 401 });
    if (caller.role !== 'admin') return Response.json({ error: 'Forbidden' }, { status: 403 });

    const body = await req.json().catch(() => ({}));
    const subject = String(body.subject || '').trim().slice(0, 120);
    const message = String(body.message || '').trim().slice(0, 4000);
    const subjectEs = String(body.subject_es || '').trim().slice(0, 120);
    const messageEs = String(body.message_es || '').trim().slice(0, 4000);
    const dryRun = body.dry_run === true;
    if (subject.length < 3 || message.length < 20) {
      return Response.json({ error: 'A subject and a message (at least 20 characters) are required' }, { status: 400 });
    }

    const key = String(body.announcement_key || '').trim().slice(0, 80) || `${slug(subject)}-${dayKey()}`;
    const db = base44.asServiceRole.entities;

    // User records do not support the paged filter form; read the list and cap
    // it so one send stays inside the request budget.
    const allMembers = await db.User.filter({});
    const recipients = allMembers
      .filter((m) => m.email && !m.is_banned && emailPrefs(m).community)
      .slice(0, MAX_RECIPIENTS);

    if (dryRun) {
      return Response.json({ success: true, dry_run: true, recipients: recipients.length, announcement_key: key });
    }

    let sent = 0;
    let skipped = 0;
    let failed = 0;

    for (const member of recipients) {
      const lang = member.language === 'es' ? 'es' : 'en';
      const dedupeKey = `community:${member.id}:${key}`;
      const prior = await db.EmailDelivery.filter({ dedupe_key: dedupeKey });
      if (prior[0] && prior[0].status === 'sent') { skipped += 1; continue; }

      const localizedSubject = lang === 'es' && subjectEs ? subjectEs : subject;
      const localizedMessage = lang === 'es' && messageEs ? messageEs : message;
      const now = new Date().toISOString();

      let delivery = null;
      try {
        const row = {
          dedupe_key: dedupeKey,
          user_id: member.id,
          recipient_email: member.email,
          event_type: 'community',
          category: 'marketing_community',
          related_id: null,
          related_type: null,
          status: 'failed',
          attempts: (prior[0]?.attempts || 0) + 1,
          last_attempt_at: now,
          language: lang,
          payload: { announcement_key: key },
        };
        delivery = prior[0]
          ? await db.EmailDelivery.update(prior[0].id, row)
          : await db.EmailDelivery.create(row);

        const res = await base44.asServiceRole.integrations.Core.SendEmail({
          to: member.email,
          template_name: 'CommunityAnnouncement',
          category: 'marketing',
          variables: {
            subject: localizedSubject,
            preview_text: localizedSubject,
            heading: localizedSubject,
            body: localizedMessage,
            cta_label: lang === 'es' ? 'Visitar Swap4Work' : 'Visit Swap4Work',
            cta_url: `${APP_URL}/`,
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
          skipped += 1;
        } else {
          await db.EmailDelivery.update(delivery.id, { status: 'sent', sent_at: new Date().toISOString() });
          sent += 1;
        }
      } catch (err) {
        if (delivery) {
          try {
            await db.EmailDelivery.update(delivery.id, {
              status: 'failed',
              error_code: String(err?.name || 'error').slice(0, 60),
              error_message: String(err?.message || err).slice(0, 300),
            });
          } catch (e) { /* nothing else to record */ }
        }
        failed += 1;
      }
    }

    return Response.json({ success: true, announcement_key: key, recipients: recipients.length, sent, skipped, failed });
  } catch (err) {
    return Response.json({ error: err.message }, { status: 500 });
  }
}