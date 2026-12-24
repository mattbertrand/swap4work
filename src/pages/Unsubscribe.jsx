import React, { useEffect, useState } from "react";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { MailCheck, MailX, Loader2 } from "lucide-react";
import { useLanguage } from "@/i18n/LanguageContext";

const LOGO = "https://media.base44.com/images/public/690d293b21b2ce5e9a6db7c8/c5cec3312_Swap4WorkFinalLogov2.png";

// Public unsubscribe page. It lives outside the app's navigation and needs no
// sign-in: the platform's per-recipient token in the URL fragment is the only
// credential, and it is never stored or sent anywhere else. The platform keeps
// the unsubscribe list, so the link keeps working for future sends.
export default function Unsubscribe() {
  const { t } = useLanguage();
  const [state, setState] = useState("loading");

  const inEditorPreview = () =>
    window.self !== window.top || /^preview(-sandbox)?--/.test(window.location.hostname);

  const send = async () => {
    const token = new URLSearchParams(window.location.hash.slice(1)).get("token");
    if (!token) {
      // In the editor preview there is no real token: show the confirmation
      // with a Preview label and send nothing.
      setState(inEditorPreview() ? "preview" : "invalid");
      return;
    }
    setState("loading");
    try {
      const res = await fetch("/api/app-emails/unsubscribe", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token }),
      });
      if (res.ok) setState("done");
      else if (res.status === 400) setState("invalid");
      else setState("error");
    } catch (e) {
      setState("error");
    }
  };

  useEffect(() => {
    send();
  }, []);

  const content = {
    loading: { icon: <Loader2 className="w-10 h-10 text-orange-500 animate-spin" />, title: t("unsub.checking"), body: "" },
    done: { icon: <MailCheck className="w-10 h-10 text-green-600" />, title: t("unsub.done_title"), body: t("unsub.done_body") },
    preview: { icon: <MailCheck className="w-10 h-10 text-green-600" />, title: t("unsub.done_title"), body: t("unsub.done_body"), badge: t("unsub.preview") },
    invalid: { icon: <MailX className="w-10 h-10 text-red-500" />, title: t("unsub.invalid_title"), body: t("unsub.invalid_body") },
    error: { icon: <MailX className="w-10 h-10 text-amber-500" />, title: t("unsub.error_title"), body: t("unsub.error_body") },
  }[state];

  return (
    <div className="min-h-screen bg-gradient-to-br from-orange-50 via-amber-50 to-yellow-50 flex flex-col items-center justify-center p-6">
      <img src={LOGO} alt="Swap4Work" className="h-24 w-auto object-contain mb-6" />
      <Card className="max-w-md w-full border-orange-100 shadow-lg">
        <CardContent className="p-8 text-center">
          <div className="flex justify-center mb-4">{content.icon}</div>
          <h1 className="text-xl font-bold text-gray-900 mb-2">{content.title}</h1>
          {content.body && <p className="text-sm text-gray-600 leading-relaxed">{content.body}</p>}
          {content.badge && (
            <span className="inline-block mt-3 text-xs font-semibold text-gray-600 bg-gray-100 px-2 py-1 rounded">
              {content.badge}
            </span>
          )}
          {state === "error" && (
            <Button onClick={send} className="mt-6 bg-gradient-to-r from-orange-500 to-amber-600 hover:from-orange-600 hover:to-amber-700">
              {t("unsub.retry")}
            </Button>
          )}
        </CardContent>
      </Card>
      <p className="text-xs text-gray-500 mt-6 text-center max-w-md">{t("unsub.footer")}</p>
    </div>
  );
}