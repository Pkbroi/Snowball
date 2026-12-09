import { describe, it, expect } from 'vitest';
import { idxSlug } from './slug.js';

describe('idxSlug (shared app/helper slug, T1)', () => {
  it('slugs index names the way the dataset menu does', () => {
    expect(idxSlug('Nifty 50')).toBe('nifty-50');
    // The old helper replaced only whitespace, so this came out
    // "s&p-500" in tests while the app used "s-p-500".
    expect(idxSlug('S&P 500')).toBe('s-p-500');
    expect(idxSlug('Bank Nifty')).toBe('bank-nifty');
    expect(idxSlug('  US30!  ')).toBe('us30');
    expect(idxSlug('Nifty--50')).toBe('nifty-50');
  });
});
