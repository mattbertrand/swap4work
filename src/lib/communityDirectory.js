// The directory currently runs in early-stage "community" mode: every eligible
// member is listed, whether or not they offer services.
//
// Three ideas stay separate on purpose, so the service-provider directory can
// come back later without a rewrite:
//   1. Community visibility  — appears in "Meet Your Community" (this page).
//   2. Service-provider visibility — Worker.is_visible, i.e. the member's
//      "Offer Services" setting, shown here as a badge only.
//   3. Listing / negotiation eligibility — always requires a real active
//      listing, handled by startNegotiation and the listing screens.
export const COMMUNITY_DIRECTORY_MODE = "community"; // "community" | "services"

/** True only when the member has actually published a service profile. */
export const isServiceProvider = (member) => member?.offers_services === true;