import React from "react";
import { Link } from "react-router-dom";
import { createPageUrl } from "@/utils";
import { displayName } from "@/lib/names";
import { parseSkills } from "@/lib/skills";
import { isServiceProvider } from "@/lib/communityDirectory";
import { Card, CardContent } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { MapPin, Star, ArrowRight } from "lucide-react";
import LocationCheckedBadge from "@/components/location/LocationCheckedBadge";
import { useLanguage } from "@/i18n/LanguageContext";

/**
 * One community member. Only fields the member actually has are rendered —
 * no placeholders, no invented skills, ratings or activity.
 */
export default function CommunityMemberCard({ member }) {
  const { t } = useLanguage();
  const skills = parseSkills(member.skills);
  const offersServices = isServiceProvider(member);
  const hasAbout = Boolean(member.bio) || skills.length > 0;

  const profileUrl = `${createPageUrl("PublicProfile")}?userId=${encodeURIComponent(
    member.user_id
  )}&name=${encodeURIComponent(displayName(member.full_name || ""))}`;

  return (
    <Link to={profileUrl} className="block h-full">
      <Card className="hover:shadow-xl transition-shadow border-blue-100 cursor-pointer h-full">
        <CardContent className="p-6 flex flex-col h-full">
          <div className="flex items-start gap-4 mb-4">
            {member.photo_url ? (
              <img
                src={member.photo_url}
                alt={displayName(member.full_name)}
                className="w-16 h-16 rounded-full object-cover border-2 border-blue-200"
              />
            ) : (
              <div className="w-16 h-16 rounded-full bg-gradient-to-br from-blue-400 to-cyan-500 flex items-center justify-center flex-shrink-0">
                <span className="text-white text-xl font-bold">
                  {member.full_name?.[0]?.toUpperCase()}
                </span>
              </div>
            )}

            <div className="flex-1 min-w-0">
              <h3 className="font-bold text-lg text-gray-900 truncate">
                {displayName(member.full_name)}
              </h3>

              {member.location && (
                <span className="flex items-center gap-1 truncate text-sm text-gray-600 mt-1">
                  <MapPin className="w-3 h-3 flex-shrink-0" />
                  {member.location}
                </span>
              )}

              <div className="mt-1">
                <LocationCheckedBadge userId={member.user_id} className="text-[10px] px-1.5 py-0" />
              </div>

              {member.exchange_areas?.length > 0 && (
                <p className="text-xs text-gray-500 mt-1 truncate">
                  {t("people.also_exchanges_in", { areas: member.exchange_areas.join(" · ") })}
                </p>
              )}

              {member.rating > 0 && (
                <div className="flex items-center gap-1 text-sm font-medium text-yellow-600 mt-2">
                  <Star className="w-3 h-3 fill-yellow-500 text-yellow-500" />
                  {member.rating.toFixed(1)}{" "}
                  <span className="text-gray-400 font-normal">({member.total_ratings})</span>
                </div>
              )}
            </div>
          </div>

          {member.bio && (
            <p className="text-sm text-gray-600 mb-3 line-clamp-2">{member.bio}</p>
          )}

          {skills.length > 0 && (
            <div className="flex flex-wrap gap-1 mb-3">
              {skills.slice(0, 3).map((skill, idx) => (
                <Badge
                  key={idx}
                  variant="outline"
                  className="text-xs bg-blue-50 text-blue-700 border-blue-200"
                >
                  {skill}
                </Badge>
              ))}
              {skills.length > 3 && (
                <Badge variant="outline" className="text-xs text-gray-500">
                  {t("people.more_skills", { n: skills.length - 3 })}
                </Badge>
              )}
            </div>
          )}

          {!hasAbout && (
            <p className="text-sm text-gray-500 italic mb-3">{t("people.building_profile")}</p>
          )}

          <div className="mt-auto pt-4 border-t border-gray-100 flex justify-between items-center gap-2">
            <div className="min-w-0">
              {offersServices ? (
                <Badge className="bg-blue-50 text-blue-700 border border-blue-200 hover:bg-blue-50">
                  {t("people.offers_services")}
                </Badge>
              ) : (
                <Badge variant="outline" className="text-gray-600">
                  {hasAbout ? t("people.badge_community") : t("people.badge_new")}
                </Badge>
              )}
              {member.completed_trades > 0 && (
                <p className="text-xs text-gray-500 mt-1">
                  {t("people.trades_completed", { n: member.completed_trades })}
                </p>
              )}
            </div>
            <Button
              size="sm"
              variant="ghost"
              className="text-blue-600 hover:text-blue-700 hover:bg-blue-50 p-0 h-auto font-medium flex-shrink-0"
            >
              {t("people.view_profile")} <ArrowRight className="w-3 h-3 ml-1" />
            </Button>
          </div>
        </CardContent>
      </Card>
    </Link>
  );
}