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

const fold = (s: string) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().trim();
const asSet = (xs: string[]) => new Set(xs.map(fold));
const LATAM_SET = asSet([...LATAM_COUNTRIES, ...LATAM_CITIES]);
const US_SET = asSet(US_NAMES);
const OTHER_SET = asSet(OTHER_COUNTRIES);

/**
 * Classify a free-text location such as "São Paulo, SP, Brazil",
 * "London, England, United Kingdom" or "Mexico City". Each
 * comma-separated part is checked, last (the country, by convention)
 * first. Returns null when no part names a known country or LatAm city.
 */
export function classifyLocation(raw: string | null | undefined): LocationClassification | null {
  const parts = (raw ?? '').split(',').map((p) => p.trim()).filter(Boolean).reverse();
  for (const part of parts) {
    const k = fold(part);
    if (US_SET.has(k)) return { region: 'us', place: part };
    if (LATAM_SET.has(k)) return { region: 'latam', place: part };
    if (OTHER_SET.has(k)) return { region: 'other', place: part };
  }
  return null;
}

/** A company that describes its own market as Latin America is LatAm-focused wherever its office is. */
export function describesLatAmFocus(text: string): boolean {
  return /\b(?:latin america|latam|latinoam[eé]rica|am[eé]rica latina)\b/i.test(text);
}
