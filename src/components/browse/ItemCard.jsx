import React from "react";
import { Link } from "react-router-dom";
import { createPageUrl } from "@/utils";
import { displayName } from "@/lib/names";
import { MapPin, Clock, CheckCircle2, AlertCircle, Package, Calendar, ArrowRight } from "lucide-react";
import { formatDuration } from "@/lib/duration";
import { Badge } from "@/components/ui/badge";
import { Card } from "@/components/ui/card";
import { formatDistanceToNow, parseISO } from "date-fns";
import OwnerReputation from "@/components/browse/OwnerReputation";
import ReturnPrefsSummary from "@/components/listing/ReturnPrefsSummary";
import { formatPublicLocation } from "@/lib/location";
import { useLanguage } from "@/i18n/LanguageContext";

export default function ItemCard({ item, showDistance, userAgreements = [] }) {
  const { t } = useLanguage();
  // Same rule as the browse cards: real photos first, then the auto-assigned
  // category cover that service listings carry.
  const displayImage = item.photos?.length > 0 ? item.photos[0] : item.cover_image;
  // Find agreement related to this item
  const relatedAgreement = userAgreements.find(a => a.item_id === item.id);

  // Determine negotiation status badge
  const getNegotiationBadge = () => {
    if (!relatedAgreement) return null;

    const statusConfig = {
      proposed: { color: 'bg-yellow-500', icon: AlertCircle, label: t('status.pending') },
      locked: { color: 'bg-blue-500', icon: Clock, label: t('status.in_progress') },
      in_progress: { color: 'bg-purple-500', icon: Clock, label: t('status.in_progress') },
      completed: { color: 'bg-green-500', icon: CheckCircle2, label: t('status.completed') },
      cancelled: { color: 'bg-red-500', icon: AlertCircle, label: t('status.cancelled') },
      disputed: { color: 'bg-red-500', icon: AlertCircle, label: t('status.disputed') }
    };

    const config = statusConfig[relatedAgreement.status];
    if (!config) return null;

    const Icon = config.icon;

    return (
      <div className={`absolute top-3 left-3 ${config.color} text-white px-2 py-1 rounded-lg shadow-lg flex items-center gap-1 text-xs font-semibold`}>
        <Icon className="w-3 h-3" />
        {config.label}
      </div>
    );
  };

  return (
    <Link to={createPageUrl(`ItemDetail?id=${item.id}`)} className="block h-full">
      <Card className="group overflow-hidden hover:shadow-xl transition-all duration-300 cursor-pointer border-orange-100 bg-white h-full flex flex-col">
        <div className="relative h-52 overflow-hidden bg-gray-100">
          {displayImage ? (
            <img
              src={displayImage}
              alt={item.title}
              className="w-full h-full object-cover group-hover:scale-110 transition-transform duration-500"
            />
          ) : (
            <div className="w-full h-full flex items-center justify-center bg-gradient-to-br from-orange-100 to-amber-100">
              <Package className="w-16 h-16 text-orange-300" />
            </div>
          )}

          {/* Negotiation Status Badge */}
          {getNegotiationBadge()}

          {/* Category Badge */}
          {!relatedAgreement && (
            <div className="absolute top-3 left-3">
              <Badge className="bg-white/90 text-gray-900 border-0 shadow-md">
                {t(`cat.${item.category}`)}
              </Badge>
            </div>
          )}

          {/* Condition Badge */}
          {item.condition && (
            <div className="absolute top-3 right-3">
              <Badge className="bg-green-500 text-white border-0 shadow-md">
                {t(`cond.${item.condition}`)}
              </Badge>
            </div>
          )}

          {/* Distance Badge */}
          {showDistance && item.distance && (
            <div className="absolute bottom-3 right-3">
              <Badge className="bg-orange-500 text-white border-0 shadow-md">
                <MapPin className="w-3 h-3 mr-1" />
                {t("listing.mi_away", { mi: item.distance })}
              </Badge>
            </div>
          )}
        </div>

        <div className="p-5 flex flex-col flex-1">
          <h3 className="text-lg font-bold text-gray-900 mb-1.5 line-clamp-1 group-hover:text-orange-600 transition-colors">
            {item.title}
          </h3>

          <p className="text-sm text-gray-600 mb-3 line-clamp-1">
            {item.description}
          </p>

          {/* The exchange: what this listing provides and what the owner wants back */}
          <div className="bg-gradient-to-r from-orange-50 to-amber-50 border border-orange-100 rounded-xl px-3 py-2.5 mb-2">
            <p className="text-[11px] uppercase tracking-wide text-gray-500 font-semibold mb-0.5">
              {item.listing_type === "service" ? t("prefs.service_offered") : t("prefs.work_wanted")}
            </p>
            <div className="flex items-center gap-2 text-orange-600 font-bold">
              <Clock className="w-4 h-4 flex-shrink-0" />
              <span className="text-sm">
                {item.listing_type === "service"
                  ? t("prefs.service_hours_offered", { hours: formatDuration(item.required_hours) })
                  : t("prefs.item_work_wanted", { hours: formatDuration(item.required_hours) })}
              </span>
            </div>
          </div>

          <ReturnPrefsSummary item={item} className="mb-3" />

          <div className="flex items-center justify-between text-sm text-gray-500 mb-3">
            <div className="flex items-center gap-1 min-w-0">
              <MapPin className="w-4 h-4 flex-shrink-0" />
              <span className="truncate">{formatPublicLocation(item.location) || t("listing.location_not_specified")}</span>
            </div>
            {item.created_date && (
              <div className="flex items-center gap-1 flex-shrink-0">
                <Calendar className="w-3 h-3" />
                <span className="text-xs">
                  {formatDistanceToNow(parseISO(item.created_date.endsWith('Z') ? item.created_date : item.created_date + 'Z'), { addSuffix: true })}
                </span>
              </div>
            )}
          </div>

          <div className="mt-auto pt-3 border-t border-gray-100 flex items-center justify-between gap-2">
            <div className="min-w-0">
              <span className="text-xs text-gray-600 font-medium block truncate">
                {displayName(item.offerer_name)}
              </span>
              <OwnerReputation rating={item.offerer_rating} totalRatings={item.offerer_total_ratings} />
            </div>
            <span className="text-sm font-semibold text-orange-600 flex items-center gap-1 transition-all">
              {t("listing.view_listing")}
              <ArrowRight className="w-4 h-4" />
            </span>
          </div>
        </div>
      </Card>
    </Link>
  );
}