// Brings the signup or login form into view when something else points the
// visitor at it: the guest banner's "Create Free Account" button, the signup
// form's "Sign in" link, and the sidebar's "Sign in" button. On mobile these
// forms sit well below the banner/header, so without this the click looked
// like nothing had happened.

export const SIGNUP_FORM_ID = "signup-form";
export const LOGIN_FORM_ID = "login-form";

// Temporary, accessible highlight — removed again after a moment.
const HIGHLIGHT_CLASSES = ["ring-4", "ring-orange-300", "ring-offset-2", "ring-offset-orange-50"];

let highlightTimer = null;

function focusForm(formId) {
  const el = document.getElementById(formId);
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

export function focusSignupForm() {
  return focusForm(SIGNUP_FORM_ID);
}

export function focusLoginForm() {
  return focusForm(LOGIN_FORM_ID);
}