import { describe, expect, it } from 'vitest';
import { companyOrigin, companySourceView, formatHq, formatSource, intakePath } from './companySource';

describe('formatHq', () => {
  it('reads "Unknown" when neither city nor state is known', () => {
    expect(formatHq('Unknown', '??')).toBe('Unknown');
    expect(formatHq('', '')).toBe('Unknown');
    expect(formatHq(null, undefined)).toBe('Unknown');
  });
  it('shows city and state when both are known', () => {
    expect(formatHq('San Francisco', 'CA')).toBe('San Francisco, CA');
  });
  it('shows an all-caps city in normal case, leaving mixed case alone', () => {
    expect(formatHq('SAN FRANCISCO', 'CA')).toBe('San Francisco, CA');
    expect(formatHq('WINSTON-SALEM', 'NC')).toBe('Winston-Salem, NC');
    expect(formatHq('McLean', 'VA')).toBe('McLean, VA');
    expect(formatHq('NYC', 'NY')).toBe('NYC, NY');
  });
  it('drops the unknown half instead of printing a placeholder', () => {
    expect(formatHq('London', '??')).toBe('London');
    expect(formatHq('Unknown', 'TX')).toBe('TX');
  });
});

describe('companyOrigin', () => {
  it('shortens every Y Combinator spelling to YC', () => {
    for (const acc of ['Y Combinator (S26)', 'Y Combinator F26', 'YC W27', 'y combinator']) {
      expect(companyOrigin(acc, null)).toBe('YC');
    }
  });
  it('keeps other accelerators, without a cohort suffix', () => {
    expect(companyOrigin('South Park Commons', null)).toBe('South Park Commons');
    expect(companyOrigin('Techstars (Boulder 2024)', null)).toBe('Techstars');
  });
  it('prefers the accelerator over the source that surfaced the company', () => {
    expect(companyOrigin('Y Combinator (W26)', 'funding-news')).toBe('YC');
  });
  it('falls back to the discovery source', () => {
    expect(companyOrigin(undefined, 'sec')).toBe('SEC Form D');
    expect(companyOrigin(undefined, 'yc')).toBe('YC');
    expect(companyOrigin('Unknown', 'github')).toBe('GitHub');
  });
  it('is null when nothing says where the company is from', () => {
    expect(companyOrigin(undefined, undefined)).toBeNull();
    expect(companyOrigin(undefined, 'some-new-adapter')).toBeNull();
  });
});

describe('intakePath', () => {
  it('names each way into Deal Radar', () => {
    expect(intakePath({ intakeSource: 'email-intake' })).toBe('Email');
    expect(intakePath({ intakeSource: 'local-csv' })).toBe('Spreadsheet');
    expect(intakePath({ discoverySource: 'yc', discoveryRunType: 'scheduled-weekly' })).toBe('Scheduled Sourcing');
    expect(intakePath({ discoverySource: 'yc', discoveryRunType: 'scheduled-biweekly' })).toBe('Scheduled Sourcing');
    expect(intakePath({ discoverySource: 'sec', discoveryRunType: 'manual' })).toBe('Manual Sourcing');
  });
  it('says only "Sourcing" when the run that found it is not on record', () => {
    expect(intakePath({ discoverySource: 'funding-news' })).toBe('Sourcing');
  });
  it('is null with no meta', () => {
    expect(intakePath(undefined)).toBeNull();
    expect(intakePath({})).toBeNull();
  });
});

describe('formatSource', () => {
  it('matches the examples: YC by email, YC by scheduled sourcing', () => {
    expect(formatSource('Y Combinator (F26)', { intakeSource: 'email-intake' })).toBe('YC, Email');
    expect(formatSource('Y Combinator (S24)', { discoverySource: 'yc', discoveryRunType: 'scheduled-weekly' })).toBe('YC, Scheduled Sourcing');
  });
  it('shows just the path when the origin is unknown', () => {
    expect(formatSource(undefined, { intakeSource: 'email-intake' })).toBe('Email');
  });
  it('reads "Unknown" when nothing is on record', () => {
    expect(formatSource(undefined, undefined)).toBe('Unknown');
  });
});

describe('companySourceView', () => {
  it('links a YC company to its YC profile', () => {
    const v = companySourceView([{ source: 'Y Combinator public directory', url: 'https://www.ycombinator.com/companies/chromie' }], { discoverySource: 'yc' });
    expect(v).toEqual({ path: null, note: null, link: { href: 'https://www.ycombinator.com/companies/chromie', label: 'YC profile' } });
  });

  it('links a funding-news company to the article, named by its site', () => {
    const v = companySourceView([{ source: 'techcrunch.com (public RSS)', url: 'https://techcrunch.com/2026/06/11/theker-raised' }], { discoverySource: 'funding-news' });
    expect(v.link).toEqual({ href: 'https://techcrunch.com/2026/06/11/theker-raised', label: 'TechCrunch article' });
  });

  it('names an investor announcement by the investor', () => {
    const v = companySourceView([{ source: 'B Capital (official investor announcement)', url: 'https://b.capital/why-we-invested/flourish/' }], { discoverySource: 'investor-news' });
    expect(v.link?.label).toBe('B Capital announcement');
  });

  it('labels SEC and GitHub sources', () => {
    expect(companySourceView([{ source: 'SEC EDGAR (Form D)', url: 'https://www.sec.gov/Archives/x' }], { discoverySource: 'sec' }).link?.label).toBe('SEC Form D filing');
    expect(companySourceView([{ source: 'GitHub public API', url: 'https://github.com/a/b' }], { discoverySource: 'github' }).link?.label).toBe('GitHub repository');
  });

  it('uses the first link: the source that found the company, not later research', () => {
    const v = companySourceView([
      { source: 'Y Combinator public directory', url: 'https://www.ycombinator.com/companies/x' },
      { source: 'Company website', url: 'https://x.com' },
    ], { discoverySource: 'yc' });
    expect(v.link?.href).toBe('https://www.ycombinator.com/companies/x');
  });

  it('says an email company came by email, with who forwarded it and when, and no link', () => {
    const v = companySourceView([{ source: 'Forwarded email', url: 'Andrew Gonzalez; 2026-10-28' }], { intakeSource: 'email-intake' });
    expect(v).toEqual({ path: 'Email', note: 'forwarded by Andrew Gonzalez on Oct 28, 2026', link: null });
    expect(companySourceView([{ source: 'Forwarded email', url: 'Forwarded by Tester; 12/09/2026' }], { intakeSource: 'email-intake' }).note)
      .toBe('forwarded by Tester on 12/09/2026');
    expect(companySourceView([], { intakeSource: 'email-intake' })).toEqual({ path: 'Email', note: null, link: null });
  });

  it('says a spreadsheet company came from a spreadsheet, plus the link the sheet gave', () => {
    const v = companySourceView([{ source: 'Y Combinator public directory', url: 'https://www.ycombinator.com/companies/podium' }], { intakeSource: 'local-csv' });
    expect(v).toEqual({ path: 'Spreadsheet', note: null, link: { href: 'https://www.ycombinator.com/companies/podium', label: 'YC profile' } });
    const file = companySourceView([{ source: 'Uploaded file "deals.xlsx"', url: 'Row 4 of "deals.xlsx", uploaded by A on 2026-11-18' }], { intakeSource: 'local-csv' });
    expect(file).toEqual({ path: 'Spreadsheet', note: '"deals.xlsx"', link: null });
  });
});
