import { createClientFromRequest } from 'npm:@base44/sdk@0.8.54';
import { APP_URL, SENDER_IDENTITY, loadEmailRecipient, preferenceAllows, deliverTemplate } from '../../shared/email.ts';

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
//  - the announcement key locks each member to one copy of the same message, so
//    a re-run continues where the previous one stopped instead of sending twice.

const MEMBER_PAGE = 100;
const MAX_SENDS_PER_RUN = 200;
const MAX_RUNTIME_MS = 60000;
const SEND_SPACING_MS = 250;

function dayKey(date = new Date()) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit' }).format(date);
}

function slug(text: string) {
  return String(text || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'announcement';
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Every member is read in pages, so the reach count and the send cover the
// whole community instead of the first page of accounts.
async function eachMember(db, handle) {
  for (let skip = 0; ; skip += MEMBER_PAGE) {
    const page = await db.User.filter({}, 'created_date', MEMBER_PAGE, skip);
    for (const member of page) {
      const stop = await handle(member);
      if (stop) return;
    }
    if (page.length < MEMBER_PAGE) return;
  }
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

    if (dryRun) {
      let recipients = 0;
      await eachMember(db, async (member) => {
        const fresh = await loadEmailRecipient(db, member.id);
        if (fresh.user && preferenceAllows(fresh.user, 'marketing_community')) recipients += 1;
      });
      return Response.json({ success: true, dry_run: true, recipients, announcement_key: key });
    }

    let sent = 0;
    let skipped = 0;
    let failed = 0;
    let held = 0;
    let considered = 0;
    let hasMore = false;
    const startedAt = Date.now();

    await eachMember(db, async (member) => {
      if (sent >= MAX_SENDS_PER_RUN || Date.now() - startedAt > MAX_RUNTIME_MS) {
        hasMore = true;
        return true;
      }
      considered += 1;

      // The preference is re-read here, right before this member's send, so an
      // opt-out saved during the batch is honoured.
      try {
        const fresh = await loadEmailRecipient(db, member.id);
        if (!fresh.user) { skipped += 1; return false; }
        if (!preferenceAllows(fresh.user, 'marketing_community')) { skipped += 1; return false; }

        const lang = fresh.lang;
        const localizedSubject = lang === 'es' && subjectEs ? subjectEs : subject;
        const localizedMessage = lang === 'es' && messageEs ? messageEs : message;
        const variables = {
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
        };

        const result = await deliverTemplate(base44, {
          dedupeKey: `community:${member.id}:${key}`,
          userId: member.id,
          eventType: 'community',
          category: 'marketing_community',
          templateName: 'CommunityAnnouncement',
          variables,
          recipient: fresh.user,
          payload: { announcement_key: key },
        });

        if (result.status === 'sent') {
          sent += 1;
          await sleep(SEND_SPACING_MS);
        } else if (result.status === 'held') {
          held += 1;
        } else if (result.status === 'failed') {
          failed += 1;
        } else {
          skipped += 1;
        }
        return false;
      } catch (e) {
        // The app allows 140 entity requests per minute. Stop here and let the
        // admin re-run the same announcement, which resumes where this stopped.
        if (/rate limit/i.test(String(e?.message || e))) {
          hasMore = true;
          return true;
        }
        failed += 1;
        return false;
      }
    });

    return Response.json({
      success: true,
      announcement_key: key,
      considered,
      sent,
      skipped,
      failed,
      held,
      has_more: hasMore,
    });
  } catch (err) {
    return Response.json({ error: err.message }, { status: 500 });
  }
}