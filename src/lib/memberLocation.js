import { base44 } from "@/api/base44Client";

/**
 * The member's canonical public "City, ST" as resolved on the server with the
 * same rules the community directory uses, or null when there is none.
 * Never a street address or coordinates.
 */
export async function fetchMemberPublicLocation(userId) {
  if (!userId) return null;
  try {
    const res = await base44.functions.invoke("getMemberPublicLocation", { user_id: userId });
    return res.data?.location || null;
  } catch {
    return null;
  }
}