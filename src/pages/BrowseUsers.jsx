import React, { useMemo, useState } from "react";
import { base44 } from "@/api/base44Client";
import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { createPageUrl } from "@/utils";
import { Search, MapPin, Users, X, Plus, Crosshair } from "lucide-react";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Slider } from "@/components/ui/slider";
import { useBlockedUsers } from "@/hooks/useBlockedUsers";
import SignInPromptBanner from "@/components/browse/SignInPromptBanner";
import CommunityMemberCard from "@/components/community/CommunityMemberCard";
import { useAuth } from "@/lib/AuthContext";
import { useLanguage } from "@/i18n/LanguageContext";

/**
 * "Meet Your Community" — the temporary early-stage directory.
 * Lists every eligible member (service providers and members still building
 * their profile). Service offerings stay a badge, never an entry requirement.
 */
export default function BrowseUsers() {
  // Shared session from AuthProvider — no per-page auth fetch, no sign-in flash
  const { user } = useAuth();
  const { t } = useLanguage();
  const [searchTerm, setSearchTerm] = useState("");
  const [searchInput, setSearchInput] = useState("");
  const [sortBy, setSortBy] = useState("newest");
  const [maxDistance, setMaxDistance] = useState([50]);
  const [useLocation, setUseLocation] = useState(false);

  // Eligibility and privacy filtering happen on the server, which returns only
  // public fields (no email, phone, street address or coordinates).
  const { data: members = [], isLoading } = useQuery({
    queryKey: ["communityMembers"],
    queryFn: async () => {
      try {
        const res = await base44.functions.invoke("getCommunityMembers", {});
        return res.data?.members || [];
      } catch (error) {
        console.error("Could not load community members", error);
        return [];
      }
    },
  });

  const { blockedUserIds } = useBlockedUsers(user?.id);

  const handleSearch = () => {
    setSearchTerm(searchInput.trim().toLowerCase());
  };

  const filteredMembers = useMemo(() => {
    let list = members.filter((member) => {
      if (!member.display_name) return false;

      // Hide own profile
      if (user && member.user_id === user.id) return false;

      // Hide blocked users
      if (blockedUserIds.includes(member.user_id)) return false;

      // Search across the fields the card actually shows
      if (searchTerm) {
        const haystack = [member.display_name, member.bio, member.skills]
          .filter(Boolean)
          .join(" ")
          .toLowerCase();
        if (!haystack.includes(searchTerm)) return false;
      }

      return true;
    });

    if (useLocation) {
      list = list.filter(
        (member) =>
          typeof member.distance_miles === "number" && member.distance_miles <= maxDistance[0]
      );
    }

    const sorted = [...list];
    if (sortBy === "rating") {
      sorted.sort((a, b) => (b.rating || 0) - (a.rating || 0));
    } else if (sortBy === "completed") {
      sorted.sort((a, b) => (b.completed_trades || 0) - (a.completed_trades || 0));
    } else if (sortBy === "distance") {
      sorted.sort(
        (a, b) =>
          (typeof a.distance_miles === "number" ? a.distance_miles : Infinity) -
          (typeof b.distance_miles === "number" ? b.distance_miles : Infinity)
      );
    } else {
      sorted.sort((a, b) => new Date(b.created_date || 0) - new Date(a.created_date || 0));
    }

    return sorted;
  }, [members, searchTerm, user, blockedUserIds, sortBy, useLocation, maxDistance]);

  return (
    <div className="min-h-screen p-4 md:p-8">
      <div className="max-w-7xl mx-auto">
        <div className="mb-8 text-center">
          <div className="flex flex-col md:flex-row justify-between items-center mb-4">
            <h1 className="text-3xl md:text-4xl font-bold text-gray-900">
              {t("people.community_title_a")}{" "}
              <span className="text-transparent bg-clip-text bg-gradient-to-r from-blue-600 to-cyan-600">
                {t("people.community_title_b")}
              </span>
            </h1>
            <Link to={createPageUrl("Profile")}>
              <Button className="mt-4 md:mt-0 bg-blue-600 hover:bg-blue-700">
                <Plus className="w-4 h-4 mr-2" />
                {t("people.offer_services")}
              </Button>
            </Link>
          </div>
          <p className="text-lg text-gray-600 max-w-2xl mx-auto md:mx-0 mb-8 text-center md:text-left">
            {t("people.community_sub")}
          </p>
        </div>

        {/* Filters */}
        <div className="mb-8 bg-white rounded-2xl shadow-md p-6 border border-blue-100">
          <div className="flex flex-col md:flex-row gap-4">
            <div className="flex-1 flex gap-2">
              <div className="relative flex-1">
                <Search className="absolute left-3 top-1/2 transform -translate-y-1/2 w-5 h-5 text-gray-400" />
                <Input
                  placeholder={t("people.search_placeholder")}
                  value={searchInput}
                  onChange={(e) => setSearchInput(e.target.value)}
                  onKeyPress={(e) => e.key === 'Enter' && handleSearch()}
                  className="pl-10 h-12"
                />
              </div>
              <Button onClick={handleSearch} className="h-12 px-6 bg-blue-600 hover:bg-blue-700">
                {t("common.search")}
              </Button>
            </div>

            <Select value={sortBy} onValueChange={setSortBy}>
              <SelectTrigger className="w-full md:w-48 h-12">
                <SelectValue placeholder={t("filter.sort_by")} />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="newest">{t("sort.newest_members")}</SelectItem>
                <SelectItem value="rating">{t("sort.highest_rated")}</SelectItem>
                <SelectItem value="completed">{t("sort.most_active")}</SelectItem>
                {user?.latitude && <SelectItem value="distance">{t("sort.nearest")}</SelectItem>}
              </SelectContent>
            </Select>

            {user?.latitude && user?.longitude && (
              <Button
                onClick={() => setUseLocation(!useLocation)}
                variant={useLocation ? "secondary" : "outline"}
                className={`h-12 px-4 ${useLocation ? 'bg-blue-100 text-blue-700 border-blue-200' : ''}`}
              >
                <MapPin className="w-4 h-4 mr-2" />
                {useLocation ? t("browse.within_mi", { n: maxDistance[0] }) : t("people.filter_by_distance")}
                {useLocation && <X className="w-4 h-4 ml-2" />}
              </Button>
            )}
          </div>

          {/* Distance Filter Slider */}
          {useLocation && user?.latitude && (
            <div className="mt-6 pt-6 border-t border-gray-100 animate-in slide-in-from-top-2">
              <div className="flex items-center justify-between mb-4">
                <span className="text-sm font-medium text-gray-700">{t("people.max_distance")}</span>
                <Badge variant="secondary" className="bg-blue-50 text-blue-700">
                  {t("browse.within_miles", { n: maxDistance[0] })}
                </Badge>
              </div>
              <Slider
                value={maxDistance}
                onValueChange={setMaxDistance}
                min={1}
                max={100}
                step={1}
                className="w-full"
              />
              <div className="flex justify-between mt-2 text-xs text-gray-400">
                <span>{t("listing.mi_away", { mi: 1 })}</span>
                <span>{t("listing.mi_away", { mi: 100 })}</span>
              </div>
            </div>
          )}

          {/* Enable Location banner */}
          {user?.latitude && user?.longitude && !useLocation && (
            <div className="mt-6 bg-blue-50 border border-blue-200 rounded-lg p-3 flex items-start gap-3">
              <MapPin className="w-5 h-5 text-blue-600 flex-shrink-0 mt-0.5" />
              <div className="flex-1 text-sm text-blue-900">
                <p className="font-medium">{t("browse.enable_location_title")}</p>
                <p className="text-blue-700 mt-1">{t("browse.enable_location_sub_people")}</p>
              </div>
              <Button
                onClick={() => setUseLocation(true)}
                size="sm"
                className="bg-blue-600 hover:bg-blue-700 whitespace-nowrap"
              >
                {t("common.enable")}
              </Button>
            </div>
          )}

          {!user?.latitude && user && (
            <div className="mt-6 bg-blue-50 border border-blue-200 rounded-lg p-3 flex items-start gap-3">
              <Crosshair className="w-5 h-5 text-blue-600 flex-shrink-0 mt-0.5" />
              <div className="flex-1 text-sm text-blue-900">
                <p className="font-medium">{t("browse.enable_location_title")}</p>
                <p className="text-blue-700 mt-1">{t("browse.update_location_sub_people")}</p>
              </div>
              <Link to={createPageUrl("Profile")}>
                <Button size="sm" className="whitespace-nowrap">
                  {t("profile.update_profile")}
                </Button>
              </Link>
            </div>
          )}

          {!user && (
            <div className="mt-6">
              <SignInPromptBanner message={t("browse.guest_prompt_people")} />
            </div>
          )}
        </div>

        {/* Results */}
        {isLoading ? (
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-6">
            {[1, 2, 3, 4, 5, 6].map(i => (
              <div key={i} className="bg-white rounded-2xl h-80 animate-pulse" />
            ))}
          </div>
        ) : filteredMembers.length === 0 ? (
          <div className="text-center py-16">
            <Users className="w-16 h-16 mx-auto mb-4 text-gray-300" />
            <h3 className="text-xl font-semibold text-gray-900 mb-2">{t("people.no_people")}</h3>
            <p className="text-gray-500">{t("people.no_people_sub")}</p>
          </div>
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-6">
            {filteredMembers.map((member) => (
              <CommunityMemberCard key={member.user_id} member={member} />
            ))}
          </div>
        )}
      </div>
    </div>
  );
}