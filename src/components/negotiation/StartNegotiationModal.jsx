import React, { useState, useEffect, useMemo } from "react";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter, DialogDescription } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { Select, SelectContent, SelectGroup, SelectItem, SelectLabel, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Clock, Package, Loader2, ArrowRight } from "lucide-react";
import HoursMinutesInput from "@/components/forms/HoursMinutesInput";
import { formatDuration } from "@/lib/duration";
import { displayName } from "@/lib/names";
import { getAllowedOfferTypes, summarizeReturnPrefs } from "@/lib/exchangePrefs";
import { useLanguage } from "@/i18n/LanguageContext";

// Start-negotiation dialog. Clearly separates:
//   1. what the listing owner is offering (the target listing),
//   2. what the owner wants in return (their saved preferences),
//   3. what the requester is offering — one of their own eligible listings OR
//      a custom proposal described for this negotiation only.
// A published listing is never required: every member can describe an offer.
// Preferences are guidance — the owner still accepts or rejects the proposal.

const CUSTOM_MIN = 10;
const CUSTOM_MAX = 500;

export default function StartNegotiationModal({
  open,
  onClose,
  targetItem,
  targetOptions,
  myItems = [],
  myServices = [],
  onConfirm,
  loading
}) {
  const { t } = useLanguage();
  const [targetId, setTargetId] = useState("");
  const [mode, setMode] = useState("custom");
  const [offeredId, setOfferedId] = useState("");
  const [customOffer, setCustomOffer] = useState("");
  const [hours, setHours] = useState(null);
  const [workType, setWorkType] = useState("");
  const [message, setMessage] = useState("");

  const eligibleFor = (listing) => {
    const allowed = listing ? getAllowedOfferTypes(listing) : [];
    return {
      items: allowed.includes("item") ? myItems : [],
      services: allowed.includes("service") ? myServices : []
    };
  };

  // Reset whenever the dialog opens
  useEffect(() => {
    if (open) {
      const firstTarget = targetOptions?.[0] || targetItem || null;
      setTargetId(firstTarget?.id || "");
      setOfferedId("");
      setCustomOffer("");
      setHours(firstTarget?.required_hours || null);
      setWorkType("");
      setMessage("");
      const eligible = eligibleFor(firstTarget);
      setMode(eligible.items.length || eligible.services.length ? "listing" : "custom");
    }
  }, [open]);

  const target = targetOptions
    ? targetOptions.find((option) => option.id === targetId) || null
    : targetItem;

  const { items: eligibleItems, services: eligibleServices } = eligibleFor(target);
  const hasEligible = eligibleItems.length > 0 || eligibleServices.length > 0;

  const offered = useMemo(
    () => [...eligibleItems, ...eligibleServices].find((listing) => listing.id === offeredId) || null,
    [eligibleItems, eligibleServices, offeredId]
  );

  const customText = customOffer.trim();
  const customValid = customText.length >= CUSTOM_MIN && customText.length <= CUSTOM_MAX;
  const offerValid = mode === "listing" ? !!offered : customValid;
  const canSubmit = !!target && !!hours && offerValid && !loading;

  const handleTargetChange = (value) => {
    setTargetId(value);
    setOfferedId("");
    setCustomOffer("");
    const next = targetOptions?.find((option) => option.id === value);
    if (next) setHours(next.required_hours || null);
    const eligible = eligibleFor(next);
    setMode(eligible.items.length || eligible.services.length ? "listing" : "custom");
  };

  const handleConfirm = () => {
    if (!canSubmit) return;
    onConfirm({
      targetListing: target,
      offeredListing: mode === "listing" ? offered : null,
      offered_description: mode === "custom" ? customText : "",
      hours,
      work_type: mode === "listing" ? workType : "",
      message
    });
  };

  const ownerName = target ? displayName(target.offerer_name) : "";

  return (
    <Dialog open={open} onOpenChange={onClose}>
      <DialogContent className="max-w-lg max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Package className="w-5 h-5 text-orange-600" />
            {t("neg.start_title")}
          </DialogTitle>
          <DialogDescription>
            {t("neg.start_desc", { name: ownerName })}
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4 py-2">
          {/* What the owner is offering */}
          {target && (
            <div className="bg-orange-50 border border-orange-200 rounded-xl p-4">
              <p className="text-xs uppercase tracking-wide text-orange-500 font-semibold mb-1">
                {t("neg.offering_by", { name: ownerName })}
              </p>
              <p className="text-sm text-orange-900 font-medium">{target.title}</p>
              <p className="text-xs text-orange-700 mt-1">
                {target.listing_type === "service"
                  ? t("neg.up_to_service", { duration: formatDuration(target.required_hours) })
                  : t("neg.item_asking", { duration: formatDuration(target.required_hours) })}
              </p>
              <div className="mt-2 pt-2 border-t border-orange-200">
                <p className="text-xs uppercase tracking-wide text-orange-500 font-semibold mb-1">
                  {t("neg.wants_return", { name: ownerName })}
                </p>
                <p className="text-sm text-orange-900">{summarizeReturnPrefs(target, t)}</p>
              </div>
            </div>
          )}

          {/* Target listing picker (when the owner has several listings) */}
          {targetOptions && targetOptions.length > 0 && (
            <div>
              <Label>{t("neg.which_listing")}</Label>
              <Select value={targetId} onValueChange={handleTargetChange}>
                <SelectTrigger className="w-full mt-2 [&>span]:min-w-0">
                  <SelectValue placeholder={t("neg.select_listing")} />
                </SelectTrigger>
                <SelectContent className="w-[var(--radix-select-trigger-width)]">
                  {targetOptions.map((option) => (
                    <SelectItem key={option.id} value={option.id}>
                      {option.title} ({formatDuration(option.required_hours)})
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          )}

          {/* Requester's offer — an existing listing or a custom proposal */}
          <div className="space-y-3">
            <Label>{t("neg.what_offering")} <span className="text-red-500">*</span></Label>

            {hasEligible && (
              <div className="grid grid-cols-2 gap-2">
                <button
                  type="button"
                  onClick={() => setMode("listing")}
                  className={`rounded-lg border px-3 py-2 text-sm font-medium transition-colors ${
                    mode === "listing"
                      ? "border-orange-500 bg-orange-50 text-orange-900"
                      : "border-gray-200 text-gray-600 hover:bg-gray-50"
                  }`}
                >
                  {t("neg.mode_listing")}
                </button>
                <button
                  type="button"
                  onClick={() => setMode("custom")}
                  className={`rounded-lg border px-3 py-2 text-sm font-medium transition-colors ${
                    mode === "custom"
                      ? "border-orange-500 bg-orange-50 text-orange-900"
                      : "border-gray-200 text-gray-600 hover:bg-gray-50"
                  }`}
                >
                  {t("neg.mode_custom")}
                </button>
              </div>
            )}

            {mode === "listing" && (
              <Select value={offeredId} onValueChange={setOfferedId}>
                <SelectTrigger className="w-full [&>span]:min-w-0">
                  <SelectValue placeholder={t("neg.select_one_of_yours")} />
                </SelectTrigger>
                <SelectContent className="w-[var(--radix-select-trigger-width)]">
                  {eligibleItems.length > 0 && (
                    <SelectGroup>
                      <SelectLabel>{t("neg.my_items")}</SelectLabel>
                      {eligibleItems.map((listing) => (
                        <SelectItem key={listing.id} value={listing.id}>{listing.title}</SelectItem>
                      ))}
                    </SelectGroup>
                  )}
                  {eligibleServices.length > 0 && (
                    <SelectGroup>
                      <SelectLabel>{t("neg.my_services")}</SelectLabel>
                      {eligibleServices.map((listing) => (
                        <SelectItem key={listing.id} value={listing.id}>{listing.title}</SelectItem>
                      ))}
                    </SelectGroup>
                  )}
                </SelectContent>
              </Select>
            )}

            {mode === "custom" && (
              <div>
                {!hasEligible && (
                  <p className="text-xs text-gray-500 mb-2">{t("neg.custom_only_hint")}</p>
                )}
                <Textarea
                  value={customOffer}
                  onChange={(e) => setCustomOffer(e.target.value)}
                  placeholder={t("neg.custom_ph")}
                  rows={3}
                  maxLength={CUSTOM_MAX}
                />
                <div className="mt-1 flex items-start justify-between gap-2">
                  <p className="text-xs text-gray-500">{t("neg.custom_help")}</p>
                  <span className="text-xs text-gray-400 flex-shrink-0">
                    {customText.length}/{CUSTOM_MAX}
                  </span>
                </div>
                {customText.length > 0 && !customValid && (
                  <p className="text-xs text-red-600 mt-1">
                    {t("neg.custom_too_short", { min: CUSTOM_MIN })}
                  </p>
                )}
              </div>
            )}
          </div>

          {(offered || mode === "custom") && (
            <>
              <div>
                <Label>{mode === "custom" ? t("neg.custom_time") : t("neg.work_time_offering")} <span className="text-red-500">*</span></Label>
                <div className="mt-2">
                  <HoursMinutesInput value={hours} onChange={setHours} />
                </div>
                <p className="text-xs text-gray-500 mt-1">
                  {mode === "listing" && offered?.listing_type === "service"
                    ? t("neg.hours_of_service")
                    : t("neg.hours_of_work")}
                </p>
              </div>

              {mode === "listing" && (
                <div>
                  <Label htmlFor="start-work-type">{t("neg.work_type_optional")}</Label>
                  <Input
                    id="start-work-type"
                    value={workType}
                    onChange={(e) => setWorkType(e.target.value)}
                    placeholder={t("neg.work_type_ph")}
                    className="mt-2"
                  />
                </div>
              )}

              <div>
                <Label htmlFor="start-message">{t("neg.message_optional")}</Label>
                <Textarea
                  id="start-message"
                  value={message}
                  onChange={(e) => setMessage(e.target.value)}
                  placeholder={t("neg.message_ph")}
                  rows={3}
                  className="mt-2"
                />
              </div>

              {/* Plain-language exchange summary */}
              <div className="bg-gray-50 border border-gray-200 rounded-xl p-4">
                <p className="text-xs uppercase tracking-wide text-gray-500 font-semibold mb-1">{t("neg.proposed_exchange")}</p>
                <p className="text-sm text-gray-900 flex items-center gap-2 flex-wrap">
                  <Badge variant="outline" className="max-w-full">
                    <span className="truncate">
                      {mode === "custom"
                        ? t("neg.custom_badge")
                        : `${offered?.listing_type === "service" ? t("neg.your_service") : t("neg.your_item")}: ${offered?.title || ""}`}
                    </span>
                  </Badge>
                  <ArrowRight className="w-4 h-4 text-gray-400 flex-shrink-0" />
                  <Badge variant="outline" className="max-w-full">
                    <span className="truncate">{t("neg.for")}: {target?.title}</span>
                  </Badge>
                </p>
                <p className="text-xs text-gray-500 mt-2">
                  {mode === "custom"
                    ? t("neg.custom_summary", {
                        offer: customText || t("neg.custom_badge"),
                        duration: formatDuration(hours),
                        target: target?.title,
                        owner: ownerName
                      })
                    : t("neg.summary", {
                        offered: offered?.title,
                        duration: formatDuration(hours),
                        unit: offered?.listing_type === "service" ? t("neg.unit_service") : t("neg.unit_work"),
                        target: target?.title,
                        owner: ownerName
                      })}
                </p>
                <p className="text-xs text-gray-500 mt-2">{t("neg.proposal_note")}</p>
              </div>
            </>
          )}
        </div>

        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={loading}>
            {t("common.cancel")}
          </Button>
          <Button
            onClick={handleConfirm}
            disabled={!canSubmit}
            className="bg-gradient-to-r from-orange-500 to-amber-600 hover:from-orange-600 hover:to-amber-700"
          >
            {loading ? (
              <>
                <Loader2 className="w-4 h-4 mr-2 animate-spin" />
                {t("neg.sending")}
              </>
            ) : (
              <>
                <Clock className="w-4 h-4 mr-2" />
                {t("neg.send_offer")}
              </>
            )}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}