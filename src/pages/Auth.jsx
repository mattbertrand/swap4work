import React, { useState, useMemo, useEffect, useRef } from "react";
import { useSearchParams, useLocation } from "react-router-dom";
import { createPageUrl } from "@/utils";
import { base44 } from "@/api/base44Client";
import { sanitizeNextPath } from "@/lib/authNavigation";
import { focusSignupForm, focusLoginForm, SIGNUP_FORM_ID, LOGIN_FORM_ID } from "@/lib/signupFocus";
import { useLanguage } from "@/i18n/LanguageContext";
import LanguageSelector from "@/components/i18n/LanguageSelector";
import SignUpForm from "@/components/auth/SignUpForm";
import LogInForm from "@/components/auth/LogInForm";
import VerifyEmailPanel from "@/components/auth/VerifyEmailPanel";
import ChangeEmailPanel from "@/components/auth/ChangeEmailPanel";

const LOGO_URL = "https://media.base44.com/images/public/690d293b21b2ce5e9a6db7c8/72467c977_Swap4WorkFinalLogov2.png";

/**
 * In-app signup / login / verification flow, built on the platform's auth
 * backend (register → OTP email → verifyOtp → loginViaEmailPassword).
 * The pending { email, password } pair is kept in memory only, so the
 * verification step can auto-log the user in once their email is verified.
 */
export default function Auth() {
  const { t } = useLanguage();
  const [searchParams, setSearchParams] = useSearchParams();
  const nextPath = useMemo(() => sanitizeNextPath(searchParams.get("next")), [searchParams]);
  const [mode, setMode] = useState(searchParams.get("mode") === "signup" ? "signup" : "login");
  const [pending, setPending] = useState(null);
  const [loginNotice, setLoginNotice] = useState("");
  const [loginPrefillEmail, setLoginPrefillEmail] = useState("");

  // Arriving with focus=signup or focus=login (guest banner "Create Free
  // Account", sidebar "Sign in") switches to that form and brings it into view —
  // on mobile the form sits well below the banner, so without this the button
  // looked broken. Keyed on the navigation so a repeat click still focuses it.
  const location = useLocation();
  const focusedFor = useRef(null);
  useEffect(() => {
    const focus = searchParams.get("focus");
    if (focus !== "signup" && focus !== "login") return;
    if (focusedFor.current === location.key) return;
    focusedFor.current = location.key;
    setMode(focus);
    window.setTimeout(() => (focus === "signup" ? focusSignupForm() : focusLoginForm()), 120);

    // Drop the flag so it can never re-force this mode later (e.g. when the
    // user taps the switch link at the bottom of the form).
    const next = new URLSearchParams(searchParams);
    next.delete("focus");
    setSearchParams(next, { replace: true });
  }, [searchParams, setSearchParams, location.key]);

  const switchMode = (next, opts = {}) => {
    setMode(next);
    setLoginNotice(opts.notice || "");
    setLoginPrefillEmail(opts.prefillEmail || "");
    setSearchParams(
      (params) => {
        params.set("mode", next);
        return params;
      },
      { replace: true }
    );
    // Same treatment as arriving with focus=login: reveal the form that was
    // just switched to, so the change is obvious on a long page.
    if (opts.focusForm) {
      window.setTimeout(() => (next === "signup" ? focusSignupForm() : focusLoginForm()), 120);
    }
  };

  const redirectAfterLogin = () => {
    window.location.href = nextPath || createPageUrl("Home");
  };

  const handleRegistered = ({ email, password }) => {
    setPending({ email, password });
    switchMode("verify");
  };

  const handleUnverifiedLogin = ({ email, password }) => {
    setPending({ email, password });
    switchMode("verify");
  };

  const handleEmailRegistered = ({ email, password }) => {
    setPending({ email, password });
    switchMode("verify");
  };

  const handleVerified = async () => {
    try {
      await base44.auth.loginViaEmailPassword(pending.email, pending.password);
      redirectAfterLogin();
    } catch {
      switchMode("login", {
        notice: t("auth.verified_notice"),
        prefillEmail: pending.email,
      });
    }
  };

  return (
    <div className="max-w-md mx-auto px-4 py-10 md:py-14">
      <div className="flex items-center justify-end mb-8">
        <LanguageSelector />
      </div>
      <div className="text-center mb-8">
        <img src={LOGO_URL} alt="Swap4Work" className="h-12 w-auto mx-auto object-contain" />
      </div>

      <div
        id={mode === "signup" ? SIGNUP_FORM_ID : mode === "login" ? LOGIN_FORM_ID : undefined}
        className="scroll-mt-24 bg-white rounded-3xl shadow-xl border border-orange-100 p-6 md:p-8 transition-shadow"
      >
        {mode === "signup" && (
          <SignUpForm
            onRegistered={handleRegistered}
            onSwitchToLogin={() => switchMode("login", { prefillEmail: loginPrefillEmail, focusForm: true })}
            returnPath={nextPath}
          />
        )}

        {mode === "login" && (
          <LogInForm
            notice={loginNotice}
            initialEmail={loginPrefillEmail}
            onLoggedIn={redirectAfterLogin}
            onUnverified={handleUnverifiedLogin}
            onSwitchToSignUp={() => switchMode("signup", { focusForm: true })}
            returnPath={nextPath}
          />
        )}

        {mode === "verify" && pending && (
          <VerifyEmailPanel
            email={pending.email}
            onVerifySuccess={handleVerified}
            onChangeEmail={() => switchMode("change")}
          />
        )}

        {mode === "change" && pending && (
          <ChangeEmailPanel
            password={pending.password}
            onEmailRegistered={handleEmailRegistered}
            onCancel={() => switchMode("verify")}
            onSwitchToLogin={() => switchMode("login", { prefillEmail: loginPrefillEmail, focusForm: true })}
          />
        )}

        {(mode === "verify" || mode === "change") && !pending && (
          <LogInForm
            onLoggedIn={redirectAfterLogin}
            onUnverified={handleUnverifiedLogin}
            onSwitchToSignUp={() => switchMode("signup", { focusForm: true })}
            returnPath={nextPath}
          />
        )}
      </div>
    </div>
  );
}