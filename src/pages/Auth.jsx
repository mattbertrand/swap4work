import React, { useState, useMemo, useEffect, useRef } from "react";
import { useSearchParams } from "react-router-dom";
import { createPageUrl } from "@/utils";
import { base44 } from "@/api/base44Client";
import { sanitizeNextPath } from "@/lib/authNavigation";
import { focusSignupForm, SIGNUP_FORM_ID } from "@/lib/signupFocus";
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

  // "Create Free Account" from the guest banner links here with focus=signup.
  // Switch to the signup form and bring it into view — on mobile the form sits
  // well below the banner, so without this the button looked broken.
  const focusHandled = useRef(false);
  useEffect(() => {
    if (searchParams.get("focus") !== "signup" || focusHandled.current) return;
    focusHandled.current = true;
    setMode("signup");
    window.setTimeout(() => focusSignupForm(), 120);

    // Drop the flag so it can never re-force signup mode later (e.g. when the
    // user taps "Log in" at the bottom of the form).
    const next = new URLSearchParams(searchParams);
    next.delete("focus");
    setSearchParams(next, { replace: true });
  }, [searchParams, setSearchParams]);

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
        id={mode === "signup" ? SIGNUP_FORM_ID : undefined}
        className="scroll-mt-24 bg-white rounded-3xl shadow-xl border border-orange-100 p-6 md:p-8 transition-shadow"
      >
        {mode === "signup" && (
          <SignUpForm
            onRegistered={handleRegistered}
            onSwitchToLogin={() => switchMode("login", { prefillEmail: loginPrefillEmail })}
            returnPath={nextPath}
          />
        )}

        {mode === "login" && (
          <LogInForm
            notice={loginNotice}
            initialEmail={loginPrefillEmail}
            onLoggedIn={redirectAfterLogin}
            onUnverified={handleUnverifiedLogin}
            onSwitchToSignUp={() => switchMode("signup")}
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
            onSwitchToLogin={() => switchMode("login", { prefillEmail: loginPrefillEmail })}
          />
        )}

        {(mode === "verify" || mode === "change") && !pending && (
          <LogInForm
            onLoggedIn={redirectAfterLogin}
            onUnverified={handleUnverifiedLogin}
            onSwitchToSignUp={() => switchMode("signup")}
            returnPath={nextPath}
          />
        )}
      </div>
    </div>
  );
}