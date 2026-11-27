// Brings the registration form into view when the guest banner's
// "Create Free Account" button is used — on the signup page itself the banner
// CTA used to navigate to the URL the user was already on, so nothing appeared
// to happen (most noticeable on mobile, where the form sits far below).

export const SIGNUP_FORM_ID = "signup-form";

// Temporary, accessible highlight — removed again after a moment.
const HIGHLIGHT_CLASSES = ["ring-4", "ring-orange-300", "ring-offset-2", "ring-offset-orange-50"];

let highlightTimer = null;

export function focusSignupForm() {
  const el = document.getElementById(SIGNUP_FORM_ID);
  if (!el) return false;

  const reduceMotion =
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  // scrollIntoView respects the form's scroll-margin-top, so the sticky header
  // never covers the heading. The field is deliberately not focused: the mobile
  // keyboard must stay closed until the user taps into it.
  el.scrollIntoView({
    behavior: reduceMotion ? "auto" : "smooth",
    block: "start",
  });

  window.clearTimeout(highlightTimer);
  HIGHLIGHT_CLASSES.forEach((cls) => el.classList.add(cls));
  highlightTimer = window.setTimeout(() => {
    HIGHLIGHT_CLASSES.forEach((cls) => el.classList.remove(cls));
  }, 1800);

  return true;
}