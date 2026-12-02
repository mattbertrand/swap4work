// Helpers for the temporary "Meet Your Community" directory.
//
// Visibility is decided on the server (getCommunityMembers) so the browser
// only ever receives public fields: no email, no phone, no street address and
// no coordinates. Distances are computed here and sent as a rounded number.

import { publicArea } from './locationAreas.ts';

// A city is never a street line. Guards against legacy records that stored a
// full address where only a city was expected.
const STREET_SUFFIX_RE =
  /\b(street|st|road|rd|avenue|ave|boulevard|blvd|drive|dr|lane|ln|court|ct|circle|cir|place|pl|terrace|ter|way|highway|hwy|parkway|pkwy|trail|trl)\b\.?$/i;

/** Canonical public "City, ST" for a stored location, or null. Never an address. */
export function publicLocation(raw: any) {
  const area = publicArea(raw);
  if (!area) return null;
  const [city] = area.split(',');
  const name = String(city || '').trim();
  if (name.length < 2 || /\d/.test(name) || !/[a-z]/i.test(name)) return null;
  if (STREET_SUFFIX_RE.test(name)) return null;
  return area;
}

/** Straight-line miles between two { latitude, longitude } points. */
export function distanceMiles(from: any, to: any) {
  const R = 3959;
  const dLat = ((to.latitude - from.latitude) * Math.PI) / 180;
  const dLon = ((to.longitude - from.longitude) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos((from.latitude * Math.PI) / 180) *
      Math.cos((to.latitude * Math.PI) / 180) *
      Math.sin(dLon / 2) *
      Math.sin(dLon / 2);
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

/** Rounded to one decimal — never more precision than the UI shows. */
export function roundedMiles(from: any, to: any) {
  if (!from || !to) return null;
  if (!Number.isFinite(from.latitude) || !Number.isFinite(from.longitude)) return null;
  if (!Number.isFinite(to.latitude) || !Number.isFinite(to.longitude)) return null;
  return Math.round(distanceMiles(from, to) * 10) / 10;
}

/**
 * Whether a member may appear on the public community surfaces: not removed,
 * banned, currently suspended, disabled, unverified or opted out. An expired
 * suspension no longer excludes a member.
 */
export function isListableMember(user: any, { deleted = false, now = Date.now() } = {}) {
  if (!user) return false;
  if (deleted) return false;
  if (user.is_banned === true) return false;
  if (user.is_suspended === true) {
    const until = user.suspension_end_date ? Date.parse(user.suspension_end_date) : NaN;
    if (!Number.isFinite(until) || until > now) return false;
  }
  if (user.disabled === true) return false;
  if (user.is_verified === false) return false;
  if (user.community_visible === false) return false;
  return true;
}