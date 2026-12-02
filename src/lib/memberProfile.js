import { base44 } from "@/api/base44Client";

/**
 * A member's public bio, skills, name and photo as resolved on the server with
 * the same rules the community directory uses — or null when the member is not
 * publicly listable. Only public fields are returned.
 */
export async function fetchMemberPublicProfile(userId) {
  if (!userId) return null;
  try {
    const res = await base44.functions.invoke("getMemberPublicProfile", { user_id: userId });
    return res.data?.profile || null;
  } catch {
    return null;
  }
}