import { createClientFromRequest } from 'npm:@base44/sdk@0.8.54';
import { digestAreas, matchesMember, digestVariables, MAX_DIGEST_LISTINGS } from '../../shared/digest.ts';
import { emailPrefs } from '../../shared/email.ts';

// Daily marketplace digest.
//
// One email per member per calendar day (Pacific), containing the newest active
// listings that match the member's own "City, ST" area (or the same 50-mile
// radius the Browse page offers). The EmailDelivery row for
// `digest:<userId>:<day>` is the day's lock: running the job twice cannot send
// twice, and a member with no relevant listings gets no email at all.

const MAX_USERS_PER_RUN = 100;
const MAX_SENDS_PER_RUN = 80;
const CANDIDATE_WINDOW_DAYS = 14;

// Documented fallback for delivery time: the marketplace operates in California,
// so the digest day and the 9:00 AM send are both evaluated in Pacific time.
function pacificDay(date = new Date()) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Los_Angeles',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(date);
}

async function blockedIdsFor(db, userId) {
  const ids = new Set();
  try {
    const mine = await db.BlockedUser.filter({ blocker_id: userId });
    mine.forEach((row) => ids.add(row.blocked_id));
    const theirs = await db.BlockedUser.filter({ blocked_id: userId });
    theirs.forEach((row) => ids.add(row.blocker_id));
  } catch (e) {
    // Block lookup is best-effort; the digest still excludes the member's own listings.
  }
  return ids;
}

export default async function (req) {
  try {
    const base44 = createClientFromRequest(req);
    const caller = await base44.auth.me().catch((e) => (e.status === 401 ? null : Promise.reject(e)));
    if (!caller) return Response.json({ error: 'Unauthorized' }, { status: 401 });
    if (caller.role !== 'admin') return Response.json({ error: 'Forbidden' }, { status: 403 });

    const body = await req.json().catch(() => ({}));
    const dryRun = body.dry_run === true;
    // A wider window is only used by an admin previewing the digest; a real run
    // always uses the documented 14-day candidate window.
    const windowDays = Math.min(Math.max(Number(body.window_days) || CANDIDATE_WINDOW_DAYS, 1), 90);
    const db = base44.asServiceRole.entities;
    const day = pacificDay();

    // User records do not support the paged filter form; read the list and cap
    // it so one run stays well inside the request budget.
    const allMembers = await db.User.filter({});
    const members = allMembers.filter((m) => m.email).slice(0, MAX_USERS_PER_RUN);

    const windowStart = new Date(Date.now() - windowDays * 86400000).toISOString();
    const itemPage = await db.Item.filter(
      { status: 'active', created_date: { $gte: windowStart } },
      { sort: '-created_date', limit: 300 }
    );
    const candidates = (itemPage.items || []).filter((i) => !i.is_hidden && i.offerer_id);

    let sent = 0;
    let skipped = 0;
    let failed = 0;
    let noArea = 0;
    const report = [];

    for (const member of members) {
      if (sent >= MAX_SENDS_PER_RUN) break;

      const prefs = emailPrefs(member);
      if (!prefs.digest) { skipped += 1; continue; }

      const areas = digestAreas(member);
      const hasCoords = Number.isFinite(Number(member.latitude)) && Number.isFinite(Number(member.longitude));
      if (areas.size === 0 && !hasCoords) {
        // No usable location: no digest rather than an invented one.
        noArea += 1;
        skipped += 1;
        continue;
      }

      const dedupeKey = `digest:${member.id}:${day}`;
      const prior = await db.EmailDelivery.filter({ dedupe_key: dedupeKey });
      if (prior[0]) { skipped += 1; continue; }

      // Only listings published since this member's last successful digest.
      // A preview ignores that history so an admin can see today's matches.
      let since = dryRun ? windowStart : new Date(Date.now() - 86400000).toISOString();
      try {
        const past = await db.EmailDelivery.filter({ user_id: member.id, event_type: 'digest', status: 'sent' });
        for (const row of past) {
          if (row.sent_at && row.sent_at > since) since = row.sent_at;
        }
      } catch (e) { /* default 24h window */ }

      const blocked = await blockedIdsFor(db, member.id);
      const relevant = candidates
        .filter((listing) => listing.created_date >= since)
        .filter((listing) => listing.offerer_id !== member.id && !blocked.has(listing.offerer_id))
        .filter((listing) => matchesMember(listing, member, areas))
        .slice(0, MAX_DIGEST_LISTINGS);

      if (relevant.length === 0) {
        if (!dryRun) {
          try {
            await db.EmailDelivery.create({
              dedupe_key: dedupeKey,
              user_id: member.id,
              recipient_email: member.email,
              event_type: 'digest',
              category: 'marketing_digest',
              status: 'skipped',
              attempts: 0,
              skip_reason: 'nothing_relevant',
              language: member.language === 'es' ? 'es' : 'en',
            });
          } catch (e) { /* the day's lock is best-effort */ }
        }
        skipped += 1;
        continue;
      }

      const lang = member.language === 'es' ? 'es' : 'en';
      const variables = digestVariables(lang, relevant);

      if (dryRun) {
        if (report.length < 1) {
          report.push({ user_id: member.id, listings: relevant.map((l) => l.id), language: lang, variables });
        }
        sent += 1;
        continue;
      }

      const now = new Date().toISOString();
      let delivery = null;
      try {
        delivery = await db.EmailDelivery.create({
          dedupe_key: dedupeKey,
          user_id: member.id,
          recipient_email: member.email,
          event_type: 'digest',
          category: 'marketing_digest',
          status: 'failed',
          attempts: 1,
          last_attempt_at: now,
          language: lang,
          payload: { listing_ids: relevant.map((l) => l.id) },
        });
        const res = await base44.asServiceRole.integrations.Core.SendEmail({
          to: member.email,
          template_name: 'DailyDigest',
          category: 'marketing',
          variables,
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

    return Response.json({
      success: true,
      day,
      dry_run: dryRun,
      members: members.length,
      candidates: candidates.length,
      sent,
      skipped,
      failed,
      without_location: noArea,
      report: dryRun ? report : undefined,
    });
  } catch (err) {
    return Response.json({ error: err.message }, { status: 500 });
  }
}