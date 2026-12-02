/**
 * Which part of the world a recorded location is in — for the one
 * geography rule that is about COUNTRY rather than US state (Andrew,
 * 2026-12-01): LatAm-focused companies are eligible; other non-US
 * companies are not.
 *
 * Deliberately conservative, like every other location rule in Deal
 * Radar: a place is classified only when its text names a country (or an
 * unambiguous LatAm city). Anything else returns null — "unknown", never
 * a guess — and an unknown location never rejects a company.
 *
 * Puerto Rico is a US territory, so it is NOT in the LatAm list; a
 * company there scores like any other non-preferred US location.
 */

export type LocationRegion = 'us' | 'latam' | 'other';

export interface LocationClassification {
  region: LocationRegion;
  /** The country (or city) the decision rests on, as written in the record. */
  place: string;
}

const LATAM_COUNTRIES = [
  'Mexico', 'México', 'Brazil', 'Brasil', 'Colombia', 'Argentina', 'Chile', 'Peru', 'Perú', 'Uruguay',
  'Paraguay', 'Bolivia', 'Ecuador', 'Venezuela', 'Costa Rica', 'Panama', 'Panamá', 'Guatemala', 'Honduras',
  'El Salvador', 'Nicaragua', 'Dominican Republic', 'República Dominicana', 'Cuba', 'Belize',
  'Latin America', 'LatAm', 'LATAM',
];

/** LatAm cities whose name alone is unambiguous (no Lima, Ohio problem). */
const LATAM_CITIES = [
  'Mexico City', 'Ciudad de México', 'CDMX', 'Guadalajara', 'Monterrey', 'São Paulo', 'Sao Paulo',
  'Rio de Janeiro', 'Bogotá', 'Bogota', 'Medellín', 'Medellin', 'Buenos Aires', 'Montevideo',
];

const US_NAMES = [
  'United States', 'United States of America', 'USA', 'U.S.A.', 'US', 'U.S.',
  'United States Minor Outlying Islands', 'U.S. Virgin Islands', 'Guam',
];

/** Countries that commonly appear in startup listings. Not exhaustive — an unlisted country is "unknown", not "other". */
const OTHER_COUNTRIES = [
  'United Kingdom', 'UK', 'U.K.', 'England', 'Scotland', 'Wales', 'Northern Ireland', 'Ireland', 'Canada',
  'India', 'China', 'Japan', 'South Korea', 'Korea', 'Singapore', 'Australia', 'New Zealand', 'Germany',
  'France', 'Spain', 'Portugal', 'Italy', 'Netherlands', 'The Netherlands', 'Belgium', 'Switzerland', 'Austria',
  'Sweden', 'Norway', 'Denmark', 'Finland', 'Iceland', 'Poland', 'Czech Republic', 'Czechia', 'Romania',
  'Hungary', 'Greece', 'Estonia', 'Latvia', 'Lithuania', 'Ukraine', 'Israel', 'United Arab Emirates', 'UAE',
  'Saudi Arabia', 'Qatar', 'Turkey', 'Türkiye', 'Egypt', 'Nigeria', 'Kenya', 'South Africa', 'Ghana', 'Morocco',
  'Indonesia', 'Vietnam', 'Philippines', 'Malaysia', 'Thailand', 'Pakistan', 'Bangladesh', 'Hong Kong', 'Taiwan',
  'Sri Lanka', 'Nepal', 'Kazakhstan', 'Russia', 'Serbia', 'Slovenia', 'Croatia', 'Bulgaria', 'Cyprus', 'Luxembourg',
  'Jordan', 'Lebanon', 'Kuwait', 'Bahrain', 'Oman', 'Senegal', 'Gabon', 'Ethiopia', 'Rwanda', 'Uganda', 'Tanzania',
  // "Georgia" is left out on purpose: it is also a US state.
];

/**
 * Major non-US startup cities, for records that store a city with no
 * country (31 production companies on 2026-12-01: "London", "Toronto",
 * "Seoul"…). Cities that share a name with a real US startup location are
 * left out on purpose — Melbourne (FL), Dublin (CA/OH), Cambridge (MA),
 * Manchester (NH), Oxford (MS), Berlin (NH), Vienna (VA), Waterloo (IA),
 * Birmingham (AL), Rome (GA) — so they stay "unknown" rather than guessed.
 */
const OTHER_CITIES = [
  'London', 'Toronto', 'Vancouver', 'Montreal', 'Montréal', 'Ottawa', 'Calgary', 'Seoul', 'Tokyo', 'Sydney',
  'Bengaluru', 'Bangalore', 'Delhi', 'New Delhi', 'Mumbai', 'Hyderabad', 'Pune', 'Chennai', 'Gurugram', 'Gurgaon',
  'Noida', 'Jakarta', 'Lagos', 'Nairobi', 'Cape Town', 'Johannesburg', 'Accra', 'Kigali', 'Cairo', 'Tel Aviv',
  'Tel Aviv-Yafo', 'Munich', 'München', 'Hamburg', 'Paris', 'Stockholm', 'Oslo', 'Copenhagen', 'Helsinki', 'Amsterdam',
  'Zurich', 'Zürich', 'Geneva', 'Madrid', 'Barcelona', 'Lisbon', 'Ljubljana', 'Tallinn', 'Prague', 'Edinburgh',
  'Nottingham', 'Dubai', 'Abu Dhabi', 'Riyadh', 'Istanbul', 'Shanghai', 'Beijing', 'Shenzhen', 'Taipei',
  'Kuala Lumpur', 'Bangkok', 'Manila', 'Ho Chi Minh City',
];

const fold = (s: string) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().trim();
const asSet = (xs: string[]) => new Set(xs.map(fold));
const LATAM_SET = asSet([...LATAM_COUNTRIES, ...LATAM_CITIES]);
const US_SET = asSet(US_NAMES);
const OTHER_SET = asSet([...OTHER_COUNTRIES, ...OTHER_CITIES]);

/**
 * Classify a free-text location such as "São Paulo, SP, Brazil",
 * "London, England, United Kingdom", "Sydney NSW" or "Mexico City". Each
 * comma-separated part is checked, last (the country, by convention)
 * first, with and without a trailing region code ("Sydney NSW" → Sydney).
 * Returns null when no part names a known country or city.
 */
export function classifyLocation(raw: string | null | undefined): LocationClassification | null {
  const parts = (raw ?? '').split(',').map((p) => p.trim()).filter(Boolean).reverse();
  for (const part of parts) {
    for (const k of new Set([fold(part), fold(part.replace(/\s+[A-Z]{2,3}$/, ''))])) {
      if (US_SET.has(k)) return { region: 'us', place: part };
      if (LATAM_SET.has(k)) return { region: 'latam', place: part };
      if (OTHER_SET.has(k)) return { region: 'other', place: part };
    }
  }
  return null;
}

const US_STATE_CODES = new Set([
  'AL', 'AK', 'AZ', 'AR', 'CA', 'CO', 'CT', 'DE', 'DC', 'FL', 'GA', 'HI', 'ID', 'IL', 'IN', 'IA', 'KS', 'KY', 'LA',
  'ME', 'MD', 'MA', 'MI', 'MN', 'MS', 'MO', 'MT', 'NE', 'NV', 'NH', 'NJ', 'NM', 'NY', 'NC', 'ND', 'OH', 'OK', 'OR',
  'PA', 'RI', 'SC', 'SD', 'TN', 'TX', 'UT', 'VT', 'VA', 'WA', 'WV', 'WI', 'WY', 'PR', 'GU', 'VI', 'AS', 'MP',
]);

/** Non-US codes that have ended up in the two-letter state field ("UK", Canadian provinces). */
const NON_US_STATE_CODES: Record<string, string> = {
  UK: 'United Kingdom', GB: 'United Kingdom',
  ON: 'Canada', BC: 'Canada', QC: 'Canada', AB: 'Canada', MB: 'Canada', SK: 'Canada', NS: 'Canada', NB: 'Canada',
  NL: 'Canada', PE: 'Canada',
};

/**
 * Classify a company record's location from its city AND state fields.
 * A recorded US state means US (the state rules apply); a non-US code in
 * the state field ("UK", "ON") means that country; otherwise the city is
 * read. A US state is trusted even when the city looks foreign ("London /
 * TX") — a recorded state is a human's or a source's statement, and
 * overriding it silently would be a guess; a reviewer corrects it.
 */
export function classifyRecordedLocation(city: string | null | undefined, state: string | null | undefined): LocationClassification | null {
  const st = (state ?? '').trim().toUpperCase();
  if (US_STATE_CODES.has(st)) return { region: 'us', place: st };
  if (NON_US_STATE_CODES[st]) return { region: 'other', place: NON_US_STATE_CODES[st] };
  return classifyLocation(city);
}

/** A company that describes its own market as Latin America is LatAm-focused wherever its office is. */
export function describesLatAmFocus(text: string): boolean {
  return /\b(?:latin america|latam|latinoam[eé]rica|am[eé]rica latina)\b/i.test(text);
}
