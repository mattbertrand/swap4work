// One public display name per member (User.display_name).
//
// setDisplayName writes it and refreshes every copied name; getCommunityMembers
// and the client helper src/lib/names.js read it. Nothing derives a public name
// from an email address, and a member's chosen name is shown exactly as typed.

export const MAX_DISPLAY_NAME = 40;

/**
 * Trim and collapse whitespace, drop control characters and angle brackets,
 * and cap the length. Returns "" when the value cannot be a display name
 * (empty, an email address, or a URL).
 */
export function normalizeDisplayName(raw) {
  const value = String(raw ?? "")
    .replace(/[\u0000-\u001f\u007f<>]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!value) return "";
  if (value.includes("@")) return "";
  if (/^https?:/i.test(value)) return "";
  return value.slice(0, MAX_DISPLAY_NAME).trim();
}

/**
 * The public-name rule the app used before display names existed. Used only to
 * seed a display name for accounts created earlier: "Matthieu Bertrand" ->
 * "Matthieu B.", "Maggy B" -> "Maggy B.", single words unchanged.
 */
export function legacyPublicName(name) {
  const value = String(name ?? "").replace(/\s+/g, " ").trim();
  if (!value) return "";
  const parts = value.split(" ");
  if (parts.length === 1) return parts[0];
  const last = parts[parts.length - 1];
  const initial = last.endsWith(".") && last.length <= 2 ? last : `${last[0].toUpperCase()}.`;
  return `${parts[0]} ${initial}`;
}

/** Authoritative public name for a member, or "" when they have none yet. */
export function resolveDisplayName(user, worker) {
  return (
    normalizeDisplayName(user?.display_name) ||
    normalizeDisplayName(worker?.full_name) ||
    normalizeDisplayName(user?.full_name) ||
    ""
  );
}