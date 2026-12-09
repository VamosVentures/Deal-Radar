/**
 * Which part of the world a recorded location is in — for the one
 * geography rule that is about COUNTRY rather than US state (Andrew,
 * 2026-12-01): LatAm-focused companies are eligible; other non-US
 * companies are not.
 *
 * Since 2026-12-09 that rule BLOCKS: a company known to be outside the US
 * and Latin America never enters the Radar — not from sourcing, email or
 * a spreadsheet — and one research later places abroad is disqualified
 * (server/services/geographyGate.ts). See outsideUsLatAm below.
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
  'Slovakia', 'Malta', 'Monaco', 'Liechtenstein', 'Albania', 'Bosnia and Herzegovina', 'North Macedonia', 'Montenegro',
  'Moldova', 'Belarus', 'Armenia', 'Azerbaijan', 'Uzbekistan', 'Mongolia', 'Cambodia', 'Myanmar', 'Tunisia', 'Algeria',
  'Zimbabwe', 'Zambia', 'Mozambique', 'Cameroon', "Côte d'Ivoire", 'Ivory Coast', 'Botswana', 'Namibia', 'Iraq', 'Macau',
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
  // Added 2026-12-09 (production records the list missed: Dakar, Rotherham,
  // Brno, Bremen), plus other common startup cities. Same rule as above:
  // no city that is also a real US startup location (Athens, Warsaw,
  // Moscow, Valencia, Durham, Lancaster, Kingston, Hamilton…).
  'Dakar', 'Rotherham', 'Brno', 'Bremen', 'Frankfurt', 'Cologne', 'Köln', 'Stuttgart', 'Düsseldorf', 'Leipzig',
  'Dresden', 'Lyon', 'Marseille', 'Toulouse', 'Milan', 'Milano', 'Turin', 'Torino', 'Kraków', 'Krakow', 'Wrocław',
  'Budapest', 'Bucharest', 'Vilnius', 'Riga', 'Kyiv', 'Kiev', 'Lviv', 'Belgrade', 'Zagreb', 'Bratislava', 'Brussels',
  'Antwerp', 'Ghent', 'Rotterdam', 'The Hague', 'Eindhoven', 'Utrecht', 'Basel', 'Lausanne', 'Gothenburg', 'Malmö',
  'Aarhus', 'Espoo', 'Porto', 'Seville', 'Bilbao', 'Glasgow', 'Bristol', 'Leeds', 'Sheffield', 'Liverpool', 'Belfast',
  'Cork', 'Galway', 'Reykjavik', 'Haifa', 'Jerusalem', 'Ahmedabad', 'Kolkata', 'Jaipur', 'Kochi', 'Chandigarh',
  'Karachi', 'Lahore', 'Islamabad', 'Dhaka', 'Colombo', 'Kathmandu', 'Osaka', 'Kyoto', 'Fukuoka', 'Busan', 'Hangzhou',
  'Guangzhou', 'Chengdu', 'Hanoi', 'Bandung', 'Brisbane', 'Adelaide', 'Canberra', 'Auckland', 'Wellington',
  'Edmonton', 'Winnipeg', 'Mississauga', 'Kitchener', 'Doha', 'Muscat', 'Amman', 'Beirut', 'Casablanca', 'Tunis',
  'Addis Ababa', 'Kampala', 'Dar es Salaam', 'Abuja', 'Pretoria', 'Almaty', 'Tbilisi', 'Yerevan', 'Ankara',
];

/**
 * Listed foreign cities that ALSO name a real US place, with the states
 * where they do. With one of these states the record is a US company
 * ("Vancouver, WA"); with any other US state the city wins — "Sydney NSW"
 * filed under VA or "Bengaluru" under CA is a wrongly entered state, not
 * a US company (three such records in production, 2026-12-09).
 */
const US_TWINS: Record<string, string[]> = {
  vancouver: ['WA'], london: ['KY', 'OH'], paris: ['TX', 'TN', 'KY', 'IL'], delhi: ['NY', 'CA'], toronto: ['OH'],
  geneva: ['NY', 'IL', 'OH'], hamburg: ['NY'], munich: ['ND'], edinburgh: ['IN'], lisbon: ['ME', 'OH'],
  madrid: ['IA', 'NM'], oslo: ['MN'], stockholm: ['WI'], copenhagen: ['NY'], amsterdam: ['NY'], montreal: ['WI'],
  ottawa: ['IL', 'KS', 'OH'], cairo: ['IL', 'GA'], manila: ['UT'], bristol: ['CT', 'TN', 'VA', 'PA', 'RI'],
  glasgow: ['KY', 'MT'], belfast: ['ME'], milan: ['TN', 'MI', 'OH'], frankfurt: ['KY', 'IL'], liverpool: ['NY'],
  leeds: ['AL'], brussels: ['WI'], dresden: ['OH'], antwerp: ['OH'], cologne: ['MN'],
};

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
  // Commas, and spaced dashes ("Dubai - United Arab Emirates"), separate parts.
  const parts = (raw ?? '').split(/,|\s[-–—]\s/).map((p) => p.trim()).filter(Boolean).reverse();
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
 * A non-US code in the state field ("UK", "ON") means that country. A US
 * state means US — unless the city is a listed foreign city or names a
 * foreign country and is not a known US twin in that state: then the city
 * wins. Before 2026-12-09 a US state always won, which let "Sydney NSW /
 * VA", "Bengaluru / CA" and "Delhi / TX" through as US companies; now
 * that a non-US location blocks a company, a state that contradicts an
 * unambiguous city is the error, not the city. "Vancouver / WA" and
 * "London / KY" stay US (US_TWINS). Otherwise the city is read.
 */
export function classifyRecordedLocation(city: string | null | undefined, state: string | null | undefined): LocationClassification | null {
  const st = (state ?? '').trim().toUpperCase();
  if (NON_US_STATE_CODES[st]) return { region: 'other', place: NON_US_STATE_CODES[st] };
  const fromCity = classifyLocation(city);
  if (US_STATE_CODES.has(st)) {
    const twinStates = fromCity ? US_TWINS[fold(fromCity.place.replace(/\s+[A-Z]{2,3}$/, ''))] ?? [] : [];
    if (fromCity?.region === 'other' && !twinStates.includes(st)) return fromCity;
    return { region: 'us', place: st };
  }
  return fromCity;
}

/**
 * The blocking rule (Andrew, 2026-12-09): the place a company is known to
 * be in when that place is outside the US and Latin America, or null when
 * the company may enter the Radar. `description` is what the company says
 * it is (name + one-liner): a company that describes its own market as
 * Latin America is eligible wherever its office is. An unknown location
 * is never blocked.
 */
export function outsideUsLatAm(
  city: string | null | undefined,
  state: string | null | undefined,
  description: string,
): LocationClassification | null {
  const loc = classifyRecordedLocation(city, state);
  if (loc?.region !== 'other' || describesLatAmFocus(description)) return null;
  return loc;
}

/** A company that describes its own market as Latin America is LatAm-focused wherever its office is. */
export function describesLatAmFocus(text: string): boolean {
  return /\b(?:latin america|latam|latinoam[eé]rica|am[eé]rica latina)\b/i.test(text);
}
