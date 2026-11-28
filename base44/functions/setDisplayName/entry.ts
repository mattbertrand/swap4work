import { createClientFromRequest } from 'npm:@base44/sdk@0.8.54';
import { normalizeDisplayName } from '../../shared/displayName.ts';

// Saves the member's chosen public name (User.display_name) and refreshes every
// place the name was copied to when the listing, negotiation, agreement,
// message, review or notification was created. Without this, a rename would
// leave older records showing the previous name.
//
// Only the signed-in member's own name can be set. Historical event logs
// (offer history, agreement history) keep the name as it was at the time.
export default async function (req) {
  try {
    const base44 = createClientFromRequest(req);
    const user = await base44.auth.me().catch((e) => (e.status === 401 ? null : Promise.reject(e)));
    if (!user) {
      return Response.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const body = await req.json().catch(() => ({}));
    const displayName = normalizeDisplayName(body.display_name);
    if (!displayName) {
      return Response.json({ error: 'invalid_display_name' }, { status: 400 });
    }

    const db = base44.asServiceRole;
    const set = { $set: { display_name: displayName } };
    await db.entities.User.update(user.id, { display_name: displayName });

    const name = displayName;
    const results = await Promise.allSettled([
      db.entities.Worker.updateMany({ user_id: user.id }, { $set: { full_name: name } }),
      db.entities.Item.updateMany({ offerer_id: user.id }, { $set: { offerer_name: name } }),
      db.entities.Negotiation.updateMany({ offerer_id: user.id }, { $set: { offerer_name: name } }),
      db.entities.Negotiation.updateMany({ bidder_id: user.id }, { $set: { bidder_name: name } }),
      db.entities.Message.updateMany({ from_user_id: user.id }, { $set: { from_user_name: name } }),
      db.entities.Agreement.updateMany({ offerer_id: user.id }, { $set: { offerer_name: name } }),
      db.entities.Agreement.updateMany({ worker_id: user.id }, { $set: { worker_name: name } }),
      db.entities.Rating.updateMany({ from_user_id: user.id }, { $set: { from_user_name: name } }),
      db.entities.Rating.updateMany({ to_user_id: user.id }, { $set: { to_user_name: name } }),
      db.entities.Notification.updateMany({ from_user_id: user.id }, { $set: { from_user_name: name } }),
    ]);

    return Response.json({
      display_name: displayName,
      updated: results.filter((r) => r.status === 'fulfilled').length,
    });
  } catch (error) {
    return Response.json({ error: error.message }, { status: 500 });
  }
}