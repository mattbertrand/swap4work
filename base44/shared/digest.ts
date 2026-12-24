// Daily marketplace digest: which new listings are relevant to which member,
// and the copy the DailyDigest email template needs.
//
// Relevance uses the marketplace's existing location model only: the member's
// public "City, ST" (plus any self-reported exchange areas) and, when both
// sides have coordinates, the same 50-mile radius the Browse page offers.
// No street addresses, no coordinates in the email, and no invented location:
// a member without a usable area simply receives no digest.

import { publicArea } from './locationAreas.ts';
import { APP_URL, SENDER_IDENTITY } from './email.ts';

export const MAX_DIGEST_LISTINGS = 4;
export const DIGEST_RADIUS_MILES = 50;

const LOGO_URL = 'https://media.base44.com/images/public/690d293b21b2ce5e9a6db7c8/c5cec3312_Swap4WorkFinalLogov2.png';

export function haversineMiles(lat1: number, lon1: number, lat2: number, lon2: number) {
  const R = 3959;
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLon = ((lon2 - lon1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos((lat1 * Math.PI) / 180) * Math.cos((lat2 * Math.PI) / 180) * Math.sin(dLon / 2) * Math.sin(dLon / 2);
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

// Canonical "City, ST" areas a member exchanges in (home area + extra areas).
export function digestAreas(user: any) {
  const areas = new Set<string>();
  const primary = publicArea(user?.location);
  if (primary) areas.add(primary.toLowerCase());
  for (const raw of Array.isArray(user?.exchange_areas) ? user.exchange_areas : []) {
    const area = publicArea(raw);
    if (area) areas.add(area.toLowerCase());
  }
  return areas;
}

export function matchesMember(listing: any, user: any, areas: Set<string>) {
  const area = publicArea(listing?.location);
  if (area && areas.has(area.toLowerCase())) return true;
  const userLat = Number(user?.latitude);
  const userLon = Number(user?.longitude);
  const itemLat = Number(listing?.latitude);
  const itemLon = Number(listing?.longitude);
  if ([userLat, userLon, itemLat, itemLon].every((n) => Number.isFinite(n))) {
    return haversineMiles(userLat, userLon, itemLat, itemLon) <= DIGEST_RADIUS_MILES;
  }
  return false;
}

export function shortText(text: any, max = 140) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (clean.length <= max) return clean;
  return `${clean.slice(0, max - 1).trimEnd()}…`;
}

export function digestCopy(lang: string) {
  if (lang === 'es') {
    return {
      subject: 'Novedades cerca de ti en Swap4Work',
      preview: 'Nuevas publicaciones en tu zona.',
      heading: 'Novedades cerca de ti',
      intro: 'Estas son las publicaciones nuevas más cercanas a tu zona. Todo se intercambia por habilidades y tiempo, sin pagos.',
      browse_label: 'Ver todas las publicaciones',
      view_label: 'Ver publicación',
    };
  }
  return {
    subject: 'New near you on Swap4Work',
    preview: 'Fresh listings in your area.',
    heading: 'New near you',
    intro: 'Here are the newest listings near you. Everything is exchanged for skills and time, never payments.',
    browse_label: 'Browse all listings',
    view_label: 'View listing',
  };
}

type DigestCard = { title: string; meta: string; desc: string; image: string; url: string; linkLabel: string };

function listingCard(listing: any, lang: string) {
  const typeLabel = listing.listing_type === 'service'
    ? (lang === 'es' ? 'Servicio' : 'Service')
    : (lang === 'es' ? 'Artículo' : 'Item');
  const area = publicArea(listing.location) || '';
  const photos = Array.isArray(listing.photos) ? listing.photos.filter(Boolean) : [];
  return {
    title: shortText(listing.title, 80),
    meta: [typeLabel, listing.category, area].filter(Boolean).join(' · '),
    desc: shortText(listing.description, 130),
    image: photos[0] || listing.cover_image || LOGO_URL,
    url: `${APP_URL}/itemdetail?id=${listing.id}`,
    linkLabel: digestCopy(lang).view_label,
  };
}

// Evergreen cards keep the digest a complete, intentional grid when only a few
// listings are new — never an empty slot.
function evergreenCards(lang: string): DigestCard[] {
  if (lang === 'es') {
    return [
      { title: 'Explorar artículos', meta: '', desc: 'Todo lo que la comunidad ofrece cerca de ti.', image: LOGO_URL, url: `${APP_URL}/browse`, linkLabel: 'Explorar' },
      { title: 'Explorar servicios', meta: '', desc: 'Habilidades y tiempo que puedes intercambiar.', image: LOGO_URL, url: `${APP_URL}/browseservices`, linkLabel: 'Explorar' },
      { title: 'Cómo funcionan los intercambios', meta: '', desc: 'Negocia, acuerda y confirma en pocos pasos.', image: LOGO_URL, url: `${APP_URL}/howitworks`, linkLabel: 'Ver cómo funciona' },
    ];
  }
  return [
    { title: 'Browse items', meta: '', desc: 'Everything the community offers near you.', image: LOGO_URL, url: `${APP_URL}/browse`, linkLabel: 'Browse' },
    { title: 'Browse services', meta: '', desc: 'Skills and time you can exchange for.', image: LOGO_URL, url: `${APP_URL}/browseservices`, linkLabel: 'Browse' },
    { title: 'How exchanges work', meta: '', desc: 'Negotiate, agree and confirm in a few steps.', image: LOGO_URL, url: `${APP_URL}/howitworks`, linkLabel: 'See how it works' },
  ];
}

// Variables for base44/emails/DailyDigest.html — always exactly four cards.
export function digestVariables(lang: string, listings: any[]) {
  const copy = digestCopy(lang);
  const cards: DigestCard[] = listings.slice(0, MAX_DIGEST_LISTINGS).map((l) => listingCard(l, lang));
  const fillers = evergreenCards(lang);
  while (cards.length < MAX_DIGEST_LISTINGS && fillers.length > 0) {
    cards.push(fillers.shift() as DigestCard);
  }
  const vars: Record<string, string> = {
    subject: copy.subject,
    preview_text: copy.preview,
    heading: copy.heading,
    intro: copy.intro,
    browse_label: copy.browse_label,
    browse_url: `${APP_URL}/browse`,
    settings_url: `${APP_URL}/profile`,
    footer_note: lang === 'es'
      ? 'Recibes el resumen diario de Swap4Work con publicaciones nuevas cerca de ti.'
      : 'You are receiving the Swap4Work daily digest of new listings near you.',
    footer_settings_label: lang === 'es' ? 'Desactivar el resumen' : 'Turn the digest off',
    footer_unsubscribe_label: lang === 'es' ? 'Darte de baja de estos correos' : 'Unsubscribe from these emails',
    footer_identity: SENDER_IDENTITY,
  };
  cards.forEach((card, index) => {
    const n = index + 1;
    vars[`item${n}_title`] = card.title;
    vars[`item${n}_meta`] = card.meta;
    vars[`item${n}_desc`] = card.desc;
    vars[`item${n}_image`] = card.image;
    vars[`item${n}_url`] = card.url;
    vars[`item${n}_link_label`] = card.linkLabel;
  });
  return vars;
}