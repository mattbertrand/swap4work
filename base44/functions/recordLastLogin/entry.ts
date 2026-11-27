import { createClientFromRequest } from 'npm:@base44/sdk@0.8.54';

/**
 * Stamps the member's most recent successful login (UTC).
 * Called only by the "Record Last Login" workflow, which fires on the platform's
 * signup/login events. Admin-only so no member can set their own timestamp.
 */
export default async function (req) {
  try {
    const base44 = createClientFromRequest(req);
    const caller = await base44.auth.me().catch((e) => (e.status === 401 ? null : Promise.reject(e)));
    if (!caller) return Response.json({ error: 'Unauthorized' }, { status: 401 });
    if (caller.role !== 'admin') return Response.json({ error: 'Forbidden' }, { status: 403 });

    const { user_id } = await req.json().catch(() => ({}));
    if (!user_id || typeof user_id !== 'string') {
      return Response.json({ error: 'user_id is required' }, { status: 400 });
    }

    const last_login_at = new Date().toISOString();
    await base44.asServiceRole.entities.User.update(user_id, { last_login_at });

    return Response.json({ success: true, user_id, last_login_at });
  } catch (error) {
    return Response.json({ error: error.message }, { status: 500 });
  }
}