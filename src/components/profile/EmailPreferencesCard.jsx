import React, { useState } from "react";
import { base44 } from "@/api/base44Client";
import { toast } from "sonner";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Switch } from "@/components/ui/switch";
import { Label } from "@/components/ui/label";
import { Mail } from "lucide-react";
import { useLanguage } from "@/i18n/LanguageContext";

// Email preferences. An absent value means "on", so existing members get the
// documented defaults without any backfill. Essential account and agreement
// emails are not listed as switches: they always arrive.
export default function EmailPreferencesCard({ user, onSaved }) {
  const { t } = useLanguage();
  const [prefs, setPrefs] = useState({
    activity: user?.email_prefs?.activity !== false,
    digest: user?.email_prefs?.digest !== false,
    community: user?.email_prefs?.community !== false,
  });
  const [saving, setSaving] = useState(false);

  const update = async (key, value) => {
    const previous = prefs;
    const next = { ...prefs, [key]: value };
    setPrefs(next);
    setSaving(true);
    try {
      await base44.auth.updateMe({ email_prefs: next });
      onSaved?.(next);
      toast.success(t("emailprefs.saved"));
    } catch (e) {
      setPrefs(previous);
      toast.error(t("emailprefs.save_error"));
    } finally {
      setSaving(false);
    }
  };

  const rows = [
    { key: "activity", title: t("emailprefs.activity"), note: t("emailprefs.activity_note") },
    { key: "digest", title: t("emailprefs.digest"), note: t("emailprefs.digest_note") },
    { key: "community", title: t("emailprefs.community"), note: t("emailprefs.community_note") },
  ];

  return (
    <Card className="border-orange-100 shadow-lg">
      <CardHeader className="border-b border-orange-100">
        <CardTitle className="flex items-center gap-2">
          <Mail className="w-5 h-5 text-orange-500" />
          {t("emailprefs.title")}
        </CardTitle>
      </CardHeader>
      <CardContent className="p-6 space-y-5">
        <p className="text-sm text-gray-600">{t("emailprefs.intro")}</p>

        {rows.map((row) => (
          <div key={row.key} className="flex items-start justify-between gap-4">
            <div className="flex-1">
              <Label htmlFor={`email-${row.key}`} className="font-medium text-gray-900">
                {row.title}
              </Label>
              <p className="text-xs text-gray-500 mt-1">{row.note}</p>
            </div>
            <Switch
              id={`email-${row.key}`}
              checked={prefs[row.key]}
              disabled={saving}
              onCheckedChange={(value) => update(row.key, value)}
            />
          </div>
        ))}

        <div className="flex items-start justify-between gap-4 pt-4 border-t border-gray-100">
          <div className="flex-1">
            <p className="font-medium text-gray-900">{t("emailprefs.essential")}</p>
            <p className="text-xs text-gray-500 mt-1">{t("emailprefs.essential_note")}</p>
          </div>
          <span className="text-xs font-semibold text-green-700 bg-green-100 px-2 py-1 rounded shrink-0">
            {t("emailprefs.always_on")}
          </span>
        </div>
      </CardContent>
    </Card>
  );
}