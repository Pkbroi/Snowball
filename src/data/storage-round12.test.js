import { describe, it, expect } from 'vitest';
import { isValidTradeDate } from './storage.js';

describe('round 12 date validation', () => {
  it('accepts real dates incl leap day', () => {
    expect(isValidTradeDate('2026-12-01')).toBe(true);
    expect(isValidTradeDate('2024-02-29')).toBe(true);
  });
  it('rejects impossible dates', () => {
    for (const d of ['2026-02-29', '2026-02-30', '2026-13-01', '2026-00-10', '2026-12-99', '2026-12-00', 'Dec 1', '', null, undefined]) {
      expect(isValidTradeDate(d)).toBe(false);
    }
  });
});
