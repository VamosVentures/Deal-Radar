import { describe, expect, it } from 'vitest';
import { founderLinksView } from './founderLinks';

describe('founderLinksView', () => {
  it('lists each named founder with title and LinkedIn when one is saved', () => {
    expect(founderLinksView([
      { name: 'Eric Rea', role: 'Founder/CEO', linkedin: 'https://www.linkedin.com/in/ericrea' },
      { name: 'Dennis Steele', role: 'Founder' },
    ])).toEqual([
      { name: 'Eric Rea', title: 'Founder/CEO', linkedin: 'https://www.linkedin.com/in/ericrea' },
      { name: 'Dennis Steele', title: 'Founder', linkedin: null },
    ]);
  });

  it('leaves out placeholder founders and unknown titles', () => {
    expect(founderLinksView([
      { name: 'Unknown founder', role: 'Unknown' },
      { name: 'Jane Doe', role: 'Unknown' },
    ])).toEqual([{ name: 'Jane Doe', title: null, linkedin: null }]);
    expect(founderLinksView([{ name: 'Unknown founder', role: 'Unknown' }])).toEqual([]);
  });

  it('links only person profiles, never a company page or another site', () => {
    expect(founderLinksView([
      { name: 'A Person', role: 'CEO', linkedin: 'https://www.linkedin.com/company/acme' },
      { name: 'B Person', role: 'CTO', linkedin: 'javascript:alert(1)' },
      { name: 'C Person', role: 'COO', linkedin: 'https://evil.example/in/c' },
    ]).map((f) => f.linkedin)).toEqual([null, null, null]);
  });

  it('shows the same person once', () => {
    expect(founderLinksView([
      { name: 'Jane Doe', role: 'CEO' }, { name: 'jane  doe', role: 'CEO' },
    ])).toHaveLength(1);
  });
});
