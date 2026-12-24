import React, { useState } from "react";
import { base44 } from "@/api/base44Client";
import { toast } from "sonner";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Label } from "@/components/ui/label";
import { Megaphone, Loader2 } from "lucide-react";

// Administrator-only community announcement. The reach check comes first so the
// admin sees the audience (and the credit cost) before anything is sent. Only
// members who kept community emails on are counted, and the message is whatever
// the admin writes — no metrics or activity are generated automatically.
export default function CommunityAnnouncementCard() {
  const empty = { subject: "", message: "", subject_es: "", message_es: "" };
  const [form, setForm] = useState(empty);
  const [reach, setReach] = useState(null);
  const [busy, setBusy] = useState(false);

  const set = (key, value) => {
    setForm((prev) => ({ ...prev, [key]: value }));
    setReach(null);
  };

  const preview = async () => {
    setBusy(true);
    try {
      const res = await base44.functions.invoke("sendCommunityAnnouncement", { ...form, dry_run: true });
      if (res.data?.error) {
        toast.error(res.data.error);
        return;
      }
      setReach(res.data.recipients);
    } catch (e) {
      toast.error("Could not check the audience");
    } finally {
      setBusy(false);
    }
  };

  const send = async () => {
    if (reach === null) return;
    const ok = window.confirm(
      `Send this announcement to ${reach} members? It uses 1 email credit per member and cannot be undone.`
    );
    if (!ok) return;
    setBusy(true);
    try {
      const res = await base44.functions.invoke("sendCommunityAnnouncement", { ...form });
      if (res.data?.error) {
        toast.error(res.data.error);
        return;
      }
      if (res.data.has_more) {
        // The batch stopped at the send or rate limit: the same message keeps
        // its announcement key, so sending again continues where it stopped.
        toast.warning(`Sent to ${res.data.sent} members so far. Send the same message again to reach the rest.`);
        setReach(res.data.sent + res.data.skipped);
        return;
      }
      toast.success(`Sent to ${res.data.sent} members (${res.data.skipped} skipped)`);
      setReach(null);
      setForm(empty);
    } catch (e) {
      toast.error("Could not send the announcement");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card className="border-orange-100 shadow-lg mb-8">
      <CardHeader className="border-b border-orange-100">
        <CardTitle className="flex items-center gap-2">
          <Megaphone className="w-5 h-5 text-orange-500" />
          Community announcement
        </CardTitle>
        <CardDescription>
          Occasional updates for members who kept community emails on. Everyone gets their own copy; no member sees another
          member's address. Spanish text is optional and used for members whose language is Spanish.
        </CardDescription>
      </CardHeader>
      <CardContent className="p-6 space-y-4">
        <div className="grid md:grid-cols-2 gap-4">
          <div>
            <Label htmlFor="ann-subject">Subject (English)</Label>
            <Input id="ann-subject" value={form.subject} onChange={(e) => set("subject", e.target.value)} className="mt-2" />
          </div>
          <div>
            <Label htmlFor="ann-subject-es">Subject (Spanish, optional)</Label>
            <Input id="ann-subject-es" value={form.subject_es} onChange={(e) => set("subject_es", e.target.value)} className="mt-2" />
          </div>
          <div>
            <Label htmlFor="ann-message">Message (English)</Label>
            <Textarea id="ann-message" rows={5} value={form.message} onChange={(e) => set("message", e.target.value)} className="mt-2" />
          </div>
          <div>
            <Label htmlFor="ann-message-es">Message (Spanish, optional)</Label>
            <Textarea id="ann-message-es" rows={5} value={form.message_es} onChange={(e) => set("message_es", e.target.value)} className="mt-2" />
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-3">
          <Button variant="outline" onClick={preview} disabled={busy || !form.subject || form.message.length < 20}>
            {busy ? <Loader2 className="w-4 h-4 mr-2 animate-spin" /> : null}
            Check reach
          </Button>
          <Button
            onClick={send}
            disabled={busy || reach === null}
            className="bg-gradient-to-r from-orange-500 to-amber-600 hover:from-orange-600 hover:to-amber-700"
          >
            {reach === null ? "Send announcement" : `Send to ${reach} members`}
          </Button>
          {reach !== null && (
            <span className="text-sm text-gray-600">
              {reach} members will receive it, about {reach} email credits.
            </span>
          )}
        </div>
      </CardContent>
    </Card>
  );
}