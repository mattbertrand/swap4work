import { createClientFromRequest } from 'npm:@base44/sdk@0.8.54';
import { publicLocation } from '../../shared/communityDirectory.ts';

// Canonical public "City, ST" for a member's profile page.
//
// Uses the exact same rules and precedence as the "Meet Your Community"
// directory (Worker.location first, then User.location), so the card and the
// profile can never disagree. Only the city and state leave the server — never
// a street address, ZIP code or coordinates.
export default async function (req) {
  try {
    const base44 = createClientFromRequest(req);
    const body = await req.json().catch(() => ({}));
    const userId = String(body.user_id || '').trim();
    if (!userId) {
      return Response.json({ error: 'user_id is required' }, { status: 400 });
    }

    const [users, workers] = await Promise.all([
      base44.asServiceRole.entities.User.filter({ id: userId }),
      base44.asServiceRole.entities.Worker.filter({ user_id: userId }),
    ]);

    const user = users[0] || null;
    const worker = workers[0] || null;

    return Response.json({
      location: publicLocation(worker?.location || user?.location),
    });
  } catch (error) {
    return Response.json({ location: null });
  }
}