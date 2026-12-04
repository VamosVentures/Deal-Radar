import { describe, expect, it } from 'vitest';
import { companyOrigin, formatHq, formatSource, intakePath } from './companySource';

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
