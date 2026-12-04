import type { CompanyMeta } from './api';

/**
 * Display helpers for the All Deals table's HQ and Source columns.
 *
 * The companies table stores an unknown location as the placeholders
 * city 'Unknown' and state '??' (both columns are NOT NULL). Those are
 * storage values, not something a reviewer should read.
 */

const UNKNOWN_CITY = 'Unknown';
const UNKNOWN_STATE = '??';

function known(value: string | null | undefined, placeholder: string): string | null {
  const v = (value ?? '').trim();
  return v && v !== placeholder ? v : null;
}

/** "SAN FRANCISCO" (as some SEC filings spell it) → "San Francisco". Mixed case is left alone. */
function unshout(s: string | null): string | null {
  // Needs a 4+ letter run, so abbreviations such as "NYC" or "DC" stay as written.
  if (!s || s !== s.toUpperCase() || !/[A-Z]{4}/.test(s)) return s;
  return s.toLowerCase().replace(/(^|[\s\-'.])([a-z])/g, (_m, sep: string, ch: string) => sep + ch.toUpperCase());
}

/** "San Francisco, CA", "London" (no US state), "CA" (no city), or "Unknown". */
export function formatHq(city: string | null | undefined, state: string | null | undefined): string {
  const parts = [unshout(known(city, UNKNOWN_CITY)), known(state, UNKNOWN_STATE)].filter((p): p is string => p !== null);
  return parts.length > 0 ? parts.join(', ') : 'Unknown';
}

/** Where a company first surfaced, by the sourcing adapter that found it. */
const DISCOVERY_ORIGIN: Record<string, string> = {
  yc: 'YC',
  sec: 'SEC Form D',
  grants: 'SBIR/STTR',
  'funding-news': 'Funding News',
  'investor-news': 'Investor News',
  producthunt: 'Product Hunt',
  github: 'GitHub',
  research: 'arXiv',
  websites: 'Company Website',
};

/**
 * Where the company is from: its accelerator when one is on record (YC,
 * South Park Commons…), otherwise the source that surfaced it. Null when
 * neither is known — e.g. a company forwarded by email with no accelerator.
 */
export function companyOrigin(accelerator: string | null | undefined, discoverySource: string | null | undefined): string | null {
  const acc = (accelerator ?? '').trim();
  if (acc && !/^(unknown|none|n\/a)$/i.test(acc)) {
    if (/\by\s*combinator\b|\byc\b/i.test(acc)) return 'YC';
    // Drop a batch/cohort suffix: "Techstars (Boulder 2024)" → "Techstars".
    return acc.replace(/\s*\(.*\)\s*$/, '').trim() || acc;
  }
  if (discoverySource) return DISCOVERY_ORIGIN[discoverySource] ?? null;
  return null;
}

/** How the company got into Deal Radar. */
export function intakePath(meta: Pick<CompanyMeta, 'discoverySource' | 'discoveryRunType' | 'intakeSource'> | undefined): string | null {
  if (!meta) return null;
  if (meta.intakeSource === 'email-intake') return 'Email';
  // Both the plain CSV upload and "Import with Claude" (CSV/Excel) tag rows 'local-csv'.
  if (meta.intakeSource === 'local-csv') return 'Spreadsheet';
  if (meta.discoveryRunType?.startsWith('scheduled')) return 'Scheduled Sourcing';
  if (meta.discoveryRunType === 'manual') return 'Manual Sourcing';
  // Sourced before runs were linked to the companies they created.
  if (meta.discoverySource) return 'Sourcing';
  return null;
}

/** "YC, Email", "SEC Form D, Scheduled Sourcing", "Email", or "Unknown". */
export function formatSource(
  accelerator: string | null | undefined,
  meta: Pick<CompanyMeta, 'discoverySource' | 'discoveryRunType' | 'intakeSource'> | undefined,
): string {
  const parts = [companyOrigin(accelerator, meta?.discoverySource), intakePath(meta)].filter((p): p is string => p !== null);
  return parts.length > 0 ? parts.join(', ') : 'Unknown';
}
