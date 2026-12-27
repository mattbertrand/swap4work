import { createClientFromRequest } from 'npm:@base44/sdk@0.8.52';
import { getActiveUser } from '../../shared/moderation.ts';
import { prepareNotification } from '../../shared/notificationLocalization.ts';
import { legacyPublicName } from '../../shared/displayName.ts';
import { sendEventEmail } from '../../shared/email.ts';
import { notifyAgreementWaitingConfirmation } from '../../shared/agreementConfirmationEmail.ts';

// Authoritative offer actions on a negotiation: counter, accept, decline.
//
// Every offer decision used to be a chain of client-side entity writes plus a
// client-built notification, which meant the wording, the recipient and the
// offer history were all supplied by the browser. Here the caller only names a
// negotiation and an action; the parties, the current offer and the recipient
// are read from the stored record. In-app notifications and emails are produced
// from that server-side state, and an email failure never fails the action.

const ACTIONS = ['counter', 'accept', 'decline'];

function formatHours(hours: number, lang: string) {
  const rounded = Math.round(hours * 100) / 100;
  const label = lang === 'es'
    ? (rounded === 1 ? 'hora' : 'horas')
    : (rounded === 1 ? 'hour' : 'hours');
  return `${rounded} ${label}`;
}

export default async function (req) {
  try {
    const base44 = createClientFromRequest(req);
    const { user, status, error } = await getActiveUser(base44);
    if (!user) return Response.json({ error }, { status });

    const body = await req.json().catch(() => ({}));
    const negotiationId = String(body.negotiation_id || '');
    const action = String(body.action || '');
    if (!negotiationId || !ACTIONS.includes(action)) {
      return Response.json({ error: 'negotiation_id and a valid action are required' }, { status: 400 });
    }

    const db = base44.asServiceRole.entities;
    let negotiation = null;
    try {
      const rows = await db.Negotiation.filter({ id: negotiationId });
      negotiation = rows[0];
    } catch (e) {
      negotiation = null;
    }
    if (!negotiation) return Response.json({ error: 'Negotiation not found' }, { status: 404 });

    const isOfferer = user.id === negotiation.offerer_id;
    const isBidder = user.id === negotiation.bidder_id;
    if (!isOfferer && !isBidder) return Response.json({ error: 'Forbidden' }, { status: 403 });
    if (negotiation.status !== 'active') {
      return Response.json({ error: 'This negotiation is no longer active' }, { status: 400 });
    }

    const otherUserId = isOfferer ? negotiation.bidder_id : negotiation.offerer_id;
    const senderName = legacyPublicName(user.display_name || user.full_name) || 'A member';
    let otherLang = 'en';
    try {
      const others = await db.User.filter({ id: otherUserId });
      if (others[0]?.language === 'es') otherLang = 'es';
    } catch (e) { /* language lookup is best-effort */ }

    const now = new Date().toISOString();

    if (action === 'counter') {
      const hours = Number(body.hours);
      if (!Number.isFinite(hours) || hours < 5 / 60 || hours > 1000) {
        return Response.json({ error: 'Please enter a valid work time (at least 5 minutes).' }, { status: 400 });
      }
      const workType = body.work_type ? String(body.work_type).slice(0, 200) : (negotiation.work_type || '');
      const note = body.message ? String(body.message).slice(0, 2000) : '';
      const history = [
        ...(negotiation.offer_history || []),
        {
          offered_by: user.id,
          offered_by_name: senderName,
          hours,
          work_type: workType,
          offered_description: negotiation.offered_description || '',
          message: note,
          timestamp: now
        }
      ];

      await db.Negotiation.update(negotiationId, {
        counter_offer_hours: hours,
        work_type: workType,
        current_offer_by: user.id,
        offer_history: history,
        last_activity: now,
        expires_at: new Date(Date.now() + 48 * 60 * 60 * 1000).toISOString()
      });

      const offerText = otherLang === 'es'
        ? `${senderName} ofreció ${formatHours(hours, 'es')}${workType ? ` por ${workType}` : ''}${note ? `\n\n${note}` : ''}`
        : `${senderName} offered ${formatHours(hours, 'en')}${workType ? ` for ${workType}` : ''}${note ? `\n\n${note}` : ''}`;
      await db.Message.create({
        negotiation_id: negotiationId,
        from_user_id: user.id,
        from_user_name: senderName,
        to_user_id: otherUserId,
        text: offerText,
        message_type: 'offer',
        proposal_hours: hours
      });

      try {
        await db.Notification.create(await prepareNotification(db, {
          user_id: otherUserId,
          type: 'counter_offer',
          title: 'New counter offer',
          message: `${user.full_name} offered ${formatHours(hours, 'en')} for ${negotiation.item_title}`,
          related_id: negotiationId,
          related_type: 'negotiation',
          link_url: `/negotiation?id=${negotiationId}`,
          from_user_id: user.id,
          from_user_name: user.full_name
        }, { key: 'counter_listing', vars: { name: senderName, hours: formatHours(hours, 'en'), title: negotiation.item_title } }));
      } catch (e) { /* in-app notification is best-effort */ }

      await sendEventEmail(base44, {
        eventType: 'counter_offer',
        userId: otherUserId,
        dedupeKey: `counter_offer:${negotiationId}:${history.length}`,
        linkPath: `/negotiation?id=${negotiationId}`,
        relatedId: negotiationId,
        relatedType: 'negotiation',
        vars: { name: senderName, hours: formatHours(hours, otherLang), title: negotiation.item_title }
      });

      return Response.json({ success: true, status: 'active', counter_offer_hours: hours });
    }

    if (action === 'decline') {
      await db.Negotiation.update(negotiationId, { status: 'declined' });

      try {
        await db.Notification.create(await prepareNotification(db, {
          user_id: otherUserId,
          type: 'offer_declined',
          title: 'Offer declined',
          message: `${user.full_name} declined the negotiation for ${negotiation.item_title}`,
          related_id: negotiationId,
          related_type: 'negotiation',
          link_url: '/browse',
          from_user_id: user.id,
          from_user_name: user.full_name
        }, { key: 'offer_declined', vars: { name: senderName, title: negotiation.item_title } }));
      } catch (e) { /* best-effort */ }

      await notifyWaitlist(db, negotiation.item_id, negotiation.item_title, 'declined', user.id);

      await sendEventEmail(base44, {
        eventType: 'offer_declined',
        userId: otherUserId,
        dedupeKey: `offer_declined:${negotiationId}`,
        linkPath: '/browse',
        relatedId: negotiationId,
        relatedType: 'negotiation',
        vars: { name: senderName, title: negotiation.item_title }
      });

      return Response.json({ success: true, status: 'declined' });
    }

    // ---- accept ----
    const agreedHours = Number(negotiation.counter_offer_hours || negotiation.initial_offer_hours) || 0;
    await db.Negotiation.update(negotiationId, { status: 'accepted', agreed_hours: agreedHours });

    // Close every other live negotiation for the listing and tell those members.
    try {
      const live = await db.Negotiation.filter({ item_id: negotiation.item_id, status: { $in: ['active', 'accepted'] } });
      for (const other of live) {
        if (other.id === negotiationId) continue;
        await db.Negotiation.update(other.id, { status: 'closed' });
        const otherParty = other.bidder_id === user.id ? other.offerer_id : other.bidder_id;
        try {
          await db.Notification.create(await prepareNotification(db, {
            user_id: otherParty,
            type: 'negotiation_closed',
            title: 'Negotiation closed',
            message: `The item owner has accepted another offer for ${negotiation.item_title}`,
            related_id: other.id,
            related_type: 'negotiation',
            link_url: '/browse',
            from_user_id: user.id,
            from_user_name: user.full_name
          }, { key: 'closed_other_offer', vars: { title: negotiation.item_title } }));
        } catch (e) { /* best-effort */ }
      }
    } catch (e) { /* closing siblings is best-effort */ }

    await notifyWaitlist(db, negotiation.item_id, negotiation.item_title, 'closed', user.id);

    // The agreement record starts here, server-side, so the accepted exchange
    // has one authoritative row with the snapshots taken at acceptance time.
    let agreement = null;
    // Set only when this call really recorded the accepter's confirmation, so the
    // waiting-participant email follows a persisted confirmation and nothing else.
    let firstConfirmationRecorded = false;
    try {
      const items = await db.Item.filter({ id: negotiation.item_id });
      const item = items[0];
      const existing = await db.Agreement.filter({
        item_id: negotiation.item_id,
        status: { $in: ['proposed', 'locked', 'in_progress'] }
      });
      if (existing[0]) {
        agreement = existing[0];
      } else {
        agreement = await db.Agreement.create({
          item_id: negotiation.item_id,
          item_title: negotiation.item_title,
          offerer_id: negotiation.offerer_id,
          offerer_name: negotiation.offerer_name,
          worker_id: negotiation.bidder_id,
          worker_name: negotiation.bidder_name,
          agreed_hours: agreedHours,
          task_description: negotiation.work_type || '',
          status: 'proposed',
          offerer_agreed: isOfferer,
          worker_agreed: isBidder,
          target_listing_type: item?.listing_type || negotiation.target_listing_type || null,
          offer_mode: negotiation.offer_mode || (negotiation.offered_listing_id ? 'listing' : 'custom'),
          offered_description: negotiation.offered_description || null,
          offered_listing_id: negotiation.offered_listing_id || null,
          offered_listing_title: negotiation.offered_listing_title || null,
          offered_listing_type: negotiation.offered_listing_type || null
        });

        // Acceptance IS this participant's terms confirmation. It is recorded in
        // the server-only ledger that confirmAgreementTerms trusts, so only the
        // other participant's confirmation is still needed.
        try {
          await db.AgreementTermsConfirmation.create({
            agreement_id: agreement.id,
            user_id: user.id,
            role: isOfferer ? 'offerer' : 'worker',
            confirmed_date: new Date().toISOString()
          });
          firstConfirmationRecorded = true;
        } catch (e) {
          // Without the ledger row this first confirmation would be invisible to
          // the transition, so the display mirror is cleared and the member can
          // confirm from the agreement page instead.
          try {
            await db.Agreement.update(
              agreement.id,
              isOfferer ? { offerer_agreed: false } : { worker_agreed: false }
            );
          } catch (e2) { /* best-effort */ }
        }
      }
    } catch (e) { /* the agreement can still be created from the negotiation page */ }

    try {
      await db.Message.create({
        negotiation_id: negotiationId,
        from_user_id: user.id,
        from_user_name: senderName,
        to_user_id: otherUserId,
        text: otherLang === 'es'
          ? `✅ ${senderName} aceptó la oferta de ${formatHours(agreedHours, 'es')}.`
          : `✅ ${senderName} accepted the offer of ${formatHours(agreedHours, 'en')}.`,
        message_type: 'system'
      });
    } catch (e) { /* best-effort */ }

    try {
      await db.Notification.create(await prepareNotification(db, {
        user_id: otherUserId,
        type: 'offer_accepted',
        title: 'Offer accepted!',
        message: `${user.full_name} accepted your offer of ${formatHours(agreedHours, 'en')} for ${negotiation.item_title}`,
        related_id: negotiationId,
        related_type: 'negotiation',
        link_url: `/negotiation?id=${negotiationId}`,
        from_user_id: user.id,
        from_user_name: user.full_name
      }, { key: 'accepted_hours', vars: { name: senderName, hours: formatHours(agreedHours, 'en'), title: negotiation.item_title } }));
    } catch (e) { /* best-effort */ }

    await sendEventEmail(base44, {
      eventType: 'offer_accepted',
      userId: otherUserId,
      dedupeKey: `offer_accepted:${negotiationId}`,
      linkPath: `/negotiation?id=${negotiationId}`,
      relatedId: negotiationId,
      relatedType: 'negotiation',
      vars: { name: senderName, title: negotiation.item_title }
    });

    // Acceptance counted as the accepter's confirmation, so the other member is
    // the one who still has to confirm: tell them once. It is a separate logical
    // email from offer_accepted above, with its own dedupe key, and it is sent
    // only when this call actually recorded that confirmation.
    if (agreement && firstConfirmationRecorded) {
      await notifyAgreementWaitingConfirmation(base44, {
        agreementId: agreement.id,
        actorId: user.id
      });
    }

    return Response.json({
      success: true,
      status: 'accepted',
      agreed_hours: agreedHours,
      agreement_id: agreement?.id || null
    });
  } catch (err) {
    return Response.json({ error: err.message }, { status: 500 });
  }
}

// Members waiting on a listing hear once when its negotiation spots change.
// In-app only: this is a low-priority marketplace signal, not an email event.
async function notifyWaitlist(db: any, itemId: string, itemTitle: string, kind: string, actorId: string) {
  try {
    const entries = await db.ItemWaitlist.filter({ item_id: itemId, notified: false });
    for (const entry of entries) {
      if (entry.user_id === actorId) continue;
      try {
        await db.Notification.create(await prepareNotification(db, {
          user_id: entry.user_id,
          type: 'item_available',
          title: kind === 'declined' ? 'Negotiation spot available' : 'Negotiation spot may be available',
          message: kind === 'declined'
            ? `A negotiation for ${itemTitle} was declined. You can now start negotiating!`
            : `A negotiation for ${itemTitle} was closed. You may be able to start negotiating now!`,
          related_id: itemId,
          related_type: 'item',
          link_url: `/itemdetail?id=${itemId}`,
          from_user_id: actorId,
          from_user_name: 'Swap4Work'
        }, kind === 'declined'
          ? { key: 'spot_open', vars: { title: itemTitle } }
          : { key: 'spot_maybe', vars: { title: itemTitle } }));
      } catch (e) { /* best-effort */ }
      try {
        await db.ItemWaitlist.update(entry.id, { notified: true, notified_date: new Date().toISOString() });
      } catch (e) { /* best-effort */ }
    }
  } catch (e) { /* waitlist is best-effort */ }
}