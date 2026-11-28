// The public name a member chose (User.display_name).
//
// Every component renders a member's name through this helper, so a chosen name
// is shown exactly as entered and a missing one falls back to the same neutral
// word everywhere — never an email address or an internal id.

export const MAX_DISPLAY_NAME_LENGTH = 40;

/** The name to show for a member. Chosen names are never shortened. */
export function displayName(name) {
  const value = String(name ?? "").replace(/\s+/g, " ").trim();
  return value || "Member";
}

/** The authoritative name from a user record. */
export function userDisplayName(user) {
  return displayName(user?.display_name || user?.full_name);
}

/**
 * Trim and validate a name the member typed. Returns "" when it is not usable
 * (empty, an email address, a link, or too long).
 */
export function sanitizeDisplayName(raw) {
  const value = String(raw ?? "")
    .replace(/[\u0000-\u001f\u007f<>]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!value || value.includes("@") || /^https?:/i.test(value)) return "";
  return value.slice(0, MAX_DISPLAY_NAME_LENGTH).trim();
}

/**
 * Prefill for the display-name step: the provider name, but only when it looks
 * like a person's name. Email-derived usernames are never suggested, because a
 * public name must not come from an email address.
 */
export function suggestDisplayName(user) {
  const full = String(user?.full_name ?? "").replace(/\s+/g, " ").trim();
  if (full && full.includes(" ") && !full.includes("@")) return full;
  return "";
}