// Helpers for routing users into the in-app auth flow and safely returning
// them to where they came from.

/** Only allow relative in-app paths as post-login destinations. */
export function sanitizeNextPath(path) {
  if (!path || typeof path !== "string") return null;
  if (!path.startsWith("/") || path.startsWith("//") || path.includes("://")) return null;
  if (path.includes("\\") || /[\x00-\x1f\x7f]/.test(path)) return null;
  return path;
}

/**
 * `focus` asks the auth page to bring that form into view and highlight it
 * (see signupFocus.js) — used when a button elsewhere sends the visitor there.
 */
export function authUrl(mode, nextPath, focus) {
  const params = new URLSearchParams();
  params.set("mode", mode);
  const next = sanitizeNextPath(nextPath);
  if (next) params.set("next", next);
  if (focus) params.set("focus", focus);
  return `/auth?${params.toString()}`;
}

export const authLoginUrl = (nextPath, focus) => authUrl("login", nextPath, focus);
export const authSignupUrl = (nextPath, focus) => authUrl("signup", nextPath, focus);