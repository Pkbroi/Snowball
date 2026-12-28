import { describe, it, expect } from 'vitest';
import { memoryBudget, DEFAULT_MEMORY_BUDGET } from './memoryBudget';

// Package 2 item 8: adaptive memory ceiling sizing.
describe('memoryBudget', () => {
  it('unknown hardware gets exactly the shipped defaults', () => {
    expect(memoryBudget()).toEqual(DEFAULT_MEMORY_BUDGET);
    expect(memoryBudget({})).toEqual(DEFAULT_MEMORY_BUDGET);
    expect(memoryBudget({ deviceMemory: undefined, hardwareConcurrency: undefined }))
      .toEqual(DEFAULT_MEMORY_BUDGET);
    expect(memoryBudget({ deviceMemory: NaN, hardwareConcurrency: 0 }))
      .toEqual(DEFAULT_MEMORY_BUDGET);
  });

  it('a typical laptop (8 GB reported, >=4 cores) is never below current caps', () => {
    for (const cores of [4, 8, 16]) {
      const b = memoryBudget({ deviceMemory: 8, hardwareConcurrency: cores });
      for (const [k, v] of Object.entries(DEFAULT_MEMORY_BUDGET)) {
        expect(b[k], k).toBeGreaterThanOrEqual(v);
      }
    }
    // 8 GB with unknown cores, and unknown memory with many cores.
    expect(memoryBudget({ deviceMemory: 8 })).toEqual(DEFAULT_MEMORY_BUDGET);
    expect(memoryBudget({ hardwareConcurrency: 16 })).toEqual(DEFAULT_MEMORY_BUDGET);
  });

  it('4 GB halves the bitmap holders and trims URL caps', () => {
    const b = memoryBudget({ deviceMemory: 4, hardwareConcurrency: 8 });
    expect(b.thumbBlobMax).toBe(400);
    expect(b.predecodeMaxCount).toBe(60);
    expect(b.predecodeMaxBytes).toBe(24 * 1024 * 1024);
    expect(b.mediumUrlMax).toBeLessThan(DEFAULT_MEMORY_BUDGET.mediumUrlMax);
    expect(b.thumbUrlMax).toBe(225);
    expect(b.groupThumbUrlMax).toBe(150);
  });

  it('2 GB or <=2 cores halves every cap, still bounded and positive', () => {
    for (const input of [
      { deviceMemory: 2, hardwareConcurrency: 8 },
      { deviceMemory: 1 },
      { deviceMemory: 8, hardwareConcurrency: 2 },
      { hardwareConcurrency: 1 },
    ]) {
      const b = memoryBudget(input);
      for (const [k, v] of Object.entries(DEFAULT_MEMORY_BUDGET)) {
        expect(b[k], k).toBe(Math.max(1, Math.round(v / 2)));
        expect(b[k], k).toBeGreaterThan(0);
      }
    }
  });

  it('caps are monotonic in reported memory', () => {
    const tiers = [1, 2, 4, 8].map((m) => memoryBudget({ deviceMemory: m, hardwareConcurrency: 8 }));
    for (let i = 1; i < tiers.length; i++) {
      for (const k of Object.keys(DEFAULT_MEMORY_BUDGET)) {
        expect(tiers[i][k], k).toBeGreaterThanOrEqual(tiers[i - 1][k]);
      }
    }
  });
});
