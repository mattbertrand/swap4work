import React, { useEffect, useState } from "react";
import { useLocation } from "react-router-dom";
import { base44 } from "@/api/base44Client";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Loader2 } from "lucide-react";
import { useAuth } from "@/lib/AuthContext";
import { useLanguage } from "@/i18n/LanguageContext";
import { sanitizeDisplayName, suggestDisplayName } from "@/lib/names";

/**
 * Lightweight display-name confirmation for accounts that do not have one yet
 * (a brand-new signup, by email or by a social provider). It cannot be
 * dismissed, so the member never enters the app under a temporary or
 * provider-derived name. Existing accounts already have a name and never see it.
 */
export default function DisplayNameGate() {
  const { user, refreshUser } = useAuth();
  const { t } = useLanguage();
  const { pathname } = useLocation();
  const [value, setValue] = useState("");
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);

  // Never interrupt the signup/verification screen itself — the member is
  // asked as soon as they reach the app.
  const onAuthFlow = /^\/auth\b/i.test(pathname);
  const needsName = !!user && !user.display_name && !onAuthFlow;

  useEffect(() => {
    if (needsName) setValue((current) => current || suggestDisplayName(user));
  }, [needsName, user]);

  if (!needsName) return null;

  const handleSubmit = async (event) => {
    event.preventDefault();
    const clean = sanitizeDisplayName(value);
    if (!clean) {
      setError(t("displayname.err_empty"));
      return;
    }
    setSaving(true);
    setError("");
    try {
      await base44.functions.invoke("setDisplayName", { display_name: clean });
      await refreshUser();
    } catch (err) {
      setError(err.response?.data?.error || t("displayname.err_generic"));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog open>
      <DialogContent className="sm:max-w-md [&>button]:hidden">
        <DialogHeader>
          <DialogTitle className="text-center text-xl">{t("displayname.title")}</DialogTitle>
          <DialogDescription className="text-center text-sm text-gray-600">
            {t("displayname.sub")}
          </DialogDescription>
        </DialogHeader>

        <form onSubmit={handleSubmit} className="space-y-4 py-2">
          <div>
            <Label htmlFor="display_name">{t("displayname.label")}</Label>
            <Input
              id="display_name"
              value={value}
              onChange={(e) => setValue(e.target.value)}
              placeholder={t("displayname.placeholder")}
              maxLength={40}
              autoComplete="nickname"
              className="mt-2"
              autoFocus
            />
            <p className="text-xs text-gray-500 mt-2">{t("displayname.hint")}</p>
          </div>

          {error && (
            <div className="rounded-xl bg-red-50 border border-red-200 p-3 text-sm text-red-700">
              {error}
            </div>
          )}

          <Button
            type="submit"
            disabled={saving}
            className="w-full h-11 text-base bg-gradient-to-r from-orange-500 to-amber-600 hover:from-orange-600 hover:to-amber-700"
          >
            {saving ? (
              <>
                <Loader2 className="w-4 h-4 animate-spin" /> {t("displayname.saving")}
              </>
            ) : (
              t("displayname.save")
            )}
          </Button>
        </form>
      </DialogContent>
    </Dialog>
  );
}