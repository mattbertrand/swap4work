import { createClientFromRequest } from 'npm:@base44/sdk@0.8.54';
import { isListableMember } from '../../shared/communityDirectory.ts';
import { resolveDisplayName } from '../../shared/displayName.ts';

// Public bio, skills, name and photo for a member's profile page.
//
// Uses the exact same precedence as the "Meet Your Community" directory
// (service profile first, then the member record), so a member without a
// service profile still shows the bio and skills the directory displays.
// Only public fields leave the server — never email, phone or coordinates.
export default async function (req) {
  try {
    const base44 = createClientFromRequest(req);
    const body = await req.json().catch(() => ({}));
    const userId = String(body.user_id || '').trim();
    if (!userId) {
      return Response.json({ error: 'user_id is required' }, { status: 400 });
    }

    const db = base44.asServiceRole.entities;
    const [users, workers, deleted] = await Promise.all([
      db.User.filter({ id: userId }),
      db.Worker.filter({ user_id: userId }),
      db.DeletedUser.filter({ user_id: userId }),
    ]);

    const user = users[0] || null;
    if (!user) return Response.json({ profile: null });
    if (!isListableMember(user, { deleted: deleted.length > 0 })) {
      return Response.json({ profile: null });
    }

    const worker = workers[0] || null;

    return Response.json({
      profile: {
        display_name: resolveDisplayName(user, worker) || null,
        photo_url: worker?.photo_url || user.photo_url || null,
        bio: String(worker?.bio || user.bio || '').trim(),
        skills: worker?.skills || user.skills || '',
      },
    });
  } catch (error) {
    return Response.json({ error: error.message }, { status: 500 });
  }
}