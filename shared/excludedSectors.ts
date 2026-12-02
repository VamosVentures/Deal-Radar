/**
 * Sectors Vamos does not invest in (Andrew, 2026-12-01): PropTech, EdTech,
 * CPG, Media and Travel. They are rare in HubSpot precisely because they
 * are not the firm's focus.
 *
 * Used in two places, with different consequences:
 *   - automatic sourcing (server/sourcing/thesisFilter.ts) REJECTS a
 *     candidate that matches, before it ever reaches the Radar;
 *   - the Fit Score (src/lib/scoring.ts) FLAGS a company already in the
 *     Radar, or one a reviewer imported on purpose: an "Excluded sector"
 *     warning and thesis fit 0. Nothing is deleted or hidden.
 *
 * Every pattern requires the company to describe ITSELF as that kind of
 * business ("an edtech platform", "a DTC skincare brand"), not merely to
 * mention the word — "social media scheduling for clinics" is not a media
 * company, and "travel nurse staffing" is health care. "Creator economy"
 * is deliberately absent: Creator & microbusiness enablement is a Future
 * of Work subcategory.
 */

export const EXCLUDED_SECTORS = ['PropTech', 'EdTech', 'CPG', 'Media', 'Travel'] as const;
export type ExcludedSector = (typeof EXCLUDED_SECTORS)[number];

const PATTERNS: { sector: ExcludedSector; pattern: RegExp }[] = [
  // PropTech
  { sector: 'PropTech', pattern: /\bprop[- ]?tech\b/i },
  { sector: 'PropTech', pattern: /\breal[- ]estate (?:tech(?:nology)?|platform|marketplace|brokerage|agents?|investors?|investing|investment platform|transactions?|developers?|listings?|software|startup|company)\b/i },
  { sector: 'PropTech', pattern: /\bcommercial real estate\b/i },
  { sector: 'PropTech', pattern: /\bproperty (?:management|managers?|owners?|technology) (?:software|platform|app|tools?)\b/i },
  { sector: 'PropTech', pattern: /\b(?:landlords?|tenants?|renters?) (?:and|&) (?:landlords?|tenants?|renters?|property managers?)\b/i },
  { sector: 'PropTech', pattern: /\b(?:home ?buying|home ?buyers?|home ?selling|home ?sellers?) (?:platform|app|marketplace|experience)\b/i },
  // EdTech
  { sector: 'EdTech', pattern: /\bed[- ]?tech\b/i },
  { sector: 'EdTech', pattern: /\beducation(?:al)? (?:technology|platform|app|company|startup|software)\b/i },
  { sector: 'EdTech', pattern: /\bK[-–]?12\b/ },
  // Not "AI course generation" or "learning management system": those
  // describe corporate and frontline training too, which is Future of
  // Work (seen on a HubSpot company the team moved forward).
  { sector: 'EdTech', pattern: /\b(?:online|virtual) (?:tutor(?:s|ing)?|courses?|learning platform|school|classes)\b/i },
  { sector: 'EdTech', pattern: /\btutoring\b/i },
  { sector: 'EdTech', pattern: /\b(?:students?|learners?) and (?:teachers|educators|parents|schools)\b/i },
  { sector: 'EdTech', pattern: /\b(?:teachers|educators|schools) and (?:students|learners)\b/i },
  { sector: 'EdTech', pattern: /\b(?:test prep|coding bootcamps?)\b/i },
  // CPG
  { sector: 'CPG', pattern: /\bCPG\b/ },
  { sector: 'CPG', pattern: /\bconsumer packaged goods\b/i },
  { sector: 'CPG', pattern: /\b(?:DTC|D2C|direct[- ]to[- ]consumer) (?:brand|company|startup|beverage|food|skincare|apparel)\b/i },
  { sector: 'CPG', pattern: /\b(?:beverage|snack|food|skincare|skin care|cosmetics?|beauty|apparel|fashion|pet food|supplements?|spirits|wine|coffee) brand\b/i },
  // Media
  { sector: 'Media', pattern: /\bmedia (?:company|startup|brand|network|business)\b/i },
  { sector: 'Media', pattern: /\bdigital media\b/i },
  { sector: 'Media', pattern: /\b(?:news|podcast|newsletter|magazine) (?:company|network|publisher|publication|outlet|platform|app)\b/i },
  { sector: 'Media', pattern: /\b(?:streaming (?:service|platform)|entertainment (?:company|platform|studio)|film (?:studio|production company)|production studio|record label|music streaming)\b/i },
  // Travel
  { sector: 'Travel', pattern: /\btravel[- ]?tech\b/i },
  { sector: 'Travel', pattern: /\btravel (?:booking|agency|agencies|app|platform|company|startup|marketplace|planning|planner|experiences?|industry)\b/i },
  { sector: 'Travel', pattern: /\bonline travel\b/i },
  { sector: 'Travel', pattern: /\b(?:hotel|flight|vacation|holiday|airline) (?:booking|bookings|rentals?|tickets)\b/i },
  { sector: 'Travel', pattern: /\b(?:trip|itinerary) planning\b/i },
  { sector: 'Travel', pattern: /\b(?:tourism|tourists)\b/i },
];

export interface ExcludedSectorMatch {
  sector: ExcludedSector;
  /** The words in the company's own description that matched. */
  evidence: string;
}

/**
 * CPG and Media name what the company IS, so a company that sells TO
 * them is not one: "carbon accounting for CPG brands" is Sustainability
 * software, "analytics for media companies" is B2B software. (PropTech,
 * EdTech and Travel are the opposite — software for real estate, schools
 * or travel agencies IS that sector — so they get no such exemption.)
 */
const CUSTOMER_EXEMPT: ReadonlySet<ExcludedSector> = new Set(['CPG', 'Media']);
const SERVES_BEFORE = /\b(?:for|to|helps?|helping|serving|serves|enables?|enabling|empowers?|empowering|supports?|with|powering|powers)\s+(?:[\w&-]+\s+){0,3}$/i;

/** The first excluded sector this description puts the company in, or null. */
export function excludedSectorIn(text: string | null | undefined): ExcludedSectorMatch | null {
  const t = text ?? '';
  if (!t.trim()) return null;
  for (const { sector, pattern } of PATTERNS) {
    const global = new RegExp(pattern.source, pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`);
    for (const m of t.matchAll(global)) {
      if (CUSTOMER_EXEMPT.has(sector) && SERVES_BEFORE.test(t.slice(Math.max(0, m.index - 60), m.index))) continue;
      return { sector, evidence: m[0] };
    }
  }
  return null;
}
