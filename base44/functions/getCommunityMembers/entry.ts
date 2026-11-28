import { createClientFromRequest } from 'npm:@base44/sdk@0.8.54';
import { publicLocation, roundedMiles } from '../../shared/communityDirectory.ts';
import { resolveDisplayName } from '../../shared/displayName.ts';

// Public member directory for the "Meet Your Community" page.
//
// Community visibility is deliberately separate from service-provider
// visibility (Worker.is_visible) and from listing/negotiation eligibility:
// a member can appear here without offering services, and appearing here never
// makes them negotiable. Only public, already-displayed profile fields leave
// the server — no email, phone, street address or coordinates.
export default async function (req) {
  try {
    const base44 = createClientFromRequest(req);
    const viewer = await base44.auth.me().catch((e) => (e.status === 401 ? null : Promise.reject(e)));

    const [users, workers, deleted] = await Promise.all([
      base44.asServiceRole.entities.User.list(),
      base44.asServiceRole.entities.Worker.list(),
      base44.asServiceRole.entities.DeletedUser.list(),
    ]);

    const deletedIds = new Set(deleted.map((d) => d.user_id));
    const workerByUser = new Map();
    for (const worker of workers) {
      if (worker.user_id) workerByUser.set(worker.user_id, worker);
    }

    const viewerRecord = viewer ? users.find((u) => u.id === viewer.id) : null;
    const viewerCoords = viewerRecord && viewerRecord.latitude && viewerRecord.longitude
      ? { latitude: Number(viewerRecord.latitude), longitude: Number(viewerRecord.longitude) }
      : null;

    const now = Date.now();
    const members = [];

    for (const u of users) {
      // The one public name the member chose (User.display_name). Members who
      // have not chosen one yet are left out rather than shown under an
      // email-derived or provider name.
      const displayName = resolveDisplayName(u, workerByUser.get(u.id));
      if (!displayName) continue;

      // Removed, banned, suspended, disabled or unverified accounts are never
      // listed. An expired suspension no longer excludes a member.
      if (deletedIds.has(u.id)) continue;
      if (u.is_banned === true) continue;
      if (u.is_suspended === true) {
        const until = u.suspension_end_date ? Date.parse(u.suspension_end_date) : NaN;
        if (!Number.isFinite(until) || until > now) continue;
      }
      if (u.disabled === true) continue;
      if (u.is_verified === false) continue;

      // Explicit opt-out (User.community_visible). Absent means listed.
      if (u.community_visible === false) continue;

      const worker = workerByUser.get(u.id) || null;
      const offersServices = worker?.is_visible === true;

      // Admin/workspace accounts are internal: they appear only through a
      // published service profile, never as community-directory entries.
      if (u.role === 'admin' && !offersServices) continue;

      const coords = worker?.latitude && worker?.longitude
        ? { latitude: Number(worker.latitude), longitude: Number(worker.longitude) }
        : u.latitude && u.longitude
          ? { latitude: Number(u.latitude), longitude: Number(u.longitude) }
          : null;

      const rawAreas = Array.isArray(worker?.exchange_areas) && worker.exchange_areas.length
        ? worker.exchange_areas
        : Array.isArray(u.exchange_areas) ? u.exchange_areas : [];
      const areas = rawAreas.map((area) => publicLocation(area)).filter(Boolean);

      members.push({
        user_id: u.id,
        display_name: displayName,
        photo_url: worker?.photo_url || u.photo_url || null,
        location: publicLocation(worker?.location || u.location),
        bio: String(worker?.bio || u.bio || '').trim(),
        skills: worker?.skills || u.skills || '',
        offers_services: offersServices,
        rating: Number(worker?.rating ?? u.rating) || 0,
        total_ratings: Number(worker?.total_ratings ?? u.total_ratings) || 0,
        completed_trades: Number(worker?.completed_trades ?? u.completed_trades) || 0,
        exchange_areas: areas.slice(0, 5),
        created_date: u.created_date || null,
        distance_miles: roundedMiles(viewerCoords, coords),
      });
    }

    return Response.json({ members });
  } catch (error) {
    return Response.json({ error: error.message }, { status: 500 });
  }
}