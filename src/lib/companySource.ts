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

/**
 * The Source row in a company's overview (Andrew, 2026-12-09): a link to
 * where the company came from, or, for email and spreadsheet intake, a
 * note saying so.
 *
 * The link is the company's first http(s) evidence URL. Every sourcing
 * adapter records its own page as the company's first evidence item (the
 * YC profile, the news article, the investor's announcement, the Form D
 * filing, the GitHub repository), and research only ever appends; a prod
 * check on 2026-12-09 found that true for every sourced company.
 */
export interface CompanySourceView {
  /** "Email", "Spreadsheet", or null for a sourced company (the link says it all). */
  path: 'Email' | 'Spreadsheet' | null;
  /** Extra words after the path: who forwarded an email and when, or the uploaded file's name. */
  note: string | null;
  link: { href: string; label: string } | null;
}

interface EvidenceLike { source: string; url: string; date?: string }

const NEWS_SITE_NAMES: Record<string, string> = {
  'techcrunch.com': 'TechCrunch',
  'techfundingnews.com': 'Tech Funding News',
  'siliconangle.com': 'SiliconANGLE',
  'sifted.eu': 'Sifted',
};

function hostOf(href: string): string {
  try { return new URL(href).hostname.replace(/^www\./, ''); } catch { return ''; }
}

function linkLabel(e: EvidenceLike, discoverySource: string | undefined): string {
  const host = hostOf(e.url);
  if (host === 'ycombinator.com') return 'YC profile';
  if (host === 'sec.gov') return 'SEC Form D filing';
  if (host === 'github.com') return 'GitHub repository';
  if (host === 'arxiv.org') return 'arXiv paper';
  if (discoverySource === 'investor-news') {
    // "B Capital (official investor announcement)" → "B Capital announcement"
    const who = e.source.replace(/\s*\(.*\)\s*$/, '').trim();
    return who ? `${who} announcement` : `${host} announcement`;
  }
  const site = NEWS_SITE_NAMES[host] ?? host;
  return discoverySource === 'funding-news' ? `${site} article` : site;
}

function formatDay(raw: string): string {
  const iso = raw.trim().match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!iso) return raw.trim();
  const d = new Date(Date.UTC(+iso[1], +iso[2] - 1, +iso[3]));
  return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
}

/** "Andrew Gonzalez; 2026-10-28" → "forwarded by Andrew Gonzalez on Oct 28, 2026". */
function emailNote(evidence: EvidenceLike[]): string | null {
  const fwd = evidence.find((e) => e.source === 'Forwarded email' && e.url.trim());
  if (!fwd) return null;
  const text = fwd.url.trim().replace(/^forwarded by\s+/i, '');
  const [who, when] = text.split(';').map((p) => p.trim());
  if (who && when) return `forwarded by ${who} on ${formatDay(when)}`;
  return text;
}

export function companySourceView(
  evidence: EvidenceLike[],
  meta: Pick<CompanyMeta, 'discoverySource' | 'intakeSource'> | undefined,
): CompanySourceView {
  const first = evidence.find((e) => /^https?:\/\//i.test(e.url ?? ''));
  const link = first ? { href: first.url, label: linkLabel(first, meta?.discoverySource) } : null;
  if (meta?.intakeSource === 'email-intake') return { path: 'Email', note: emailNote(evidence), link: null };
  if (meta?.intakeSource === 'local-csv') {
    const file = evidence.find((e) => /^Uploaded file "/.test(e.source));
    return { path: 'Spreadsheet', note: file ? file.source.replace(/^Uploaded file /, '') : null, link };
  }
  return { path: null, note: null, link };
}
