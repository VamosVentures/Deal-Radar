import { normalizeLinkedInUrl } from '../../shared/founderContact';

/**
 * The Founders row in Company overview (to-do #1, 2026-12-11): each
 * founder on record with their title and, when one is saved, a one-click
 * LinkedIn link.
 *
 * Andrew's rules: placeholder rows ("Unknown founder") are not founders
 * and are left out; a founder with no profile on record shows nothing
 * extra (no search link, no guess). Only a person profile URL
 * (`linkedin.com/in/…`) becomes a link — anything else stored in the
 * field is not rendered as one.
 */
export interface FounderLinkView {
  name: string;
  title: string | null;
  linkedin: string | null;
}

export function founderLinksView(
  founders: readonly { name: string; role?: string | null; linkedin?: string | null }[],
): FounderLinkView[] {
  const seen = new Set<string>();
  const out: FounderLinkView[] = [];
  for (const f of founders) {
    const name = (f.name ?? '').replace(/\s+/g, ' ').trim();
    if (!name || /unknown/i.test(name)) continue;
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const role = (f.role ?? '').trim();
    out.push({
      name,
      title: role && !/^unknown/i.test(role) ? role : null,
      linkedin: normalizeLinkedInUrl(f.linkedin ?? null),
    });
  }
  return out;
}
