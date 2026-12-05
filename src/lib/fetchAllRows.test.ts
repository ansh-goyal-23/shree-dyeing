import { describe, it, expect } from 'vitest';
import { fetchAllRows, chunk } from './fetchAllRows';

// Fake PostgREST: serves `total` rows but never more than `cap` per request.
const fakeTable = (total: number, cap = 1000) => {
  const rows = Array.from({ length: total }, (_, i) => ({ id: i }));
  let calls = 0;
  const build = () => ({
    range: async (from: number, to: number) => {
      calls++;
      return { data: rows.slice(from, Math.min(to + 1, from + cap)), error: null };
    },
  });
  return { build, calls: () => calls };
};

describe('fetchAllRows', () => {
  it('returns every row when the table is larger than one page', async () => {
    const t = fakeTable(2350);
    const out = await fetchAllRows(t.build);
    expect(out).toHaveLength(2350);
    expect(new Set(out.map(r => r.id)).size).toBe(2350);
    expect(t.calls()).toBe(3);
  });
  it('handles an exact multiple of the page size and an empty table', async () => {
    expect(await fetchAllRows(fakeTable(2000).build)).toHaveLength(2000);
    expect(await fetchAllRows(fakeTable(0).build)).toHaveLength(0);
  });
  it('throws the server error', async () => {
    const build = () => ({ range: async () => ({ data: null, error: new Error('boom') }) });
    await expect(fetchAllRows(build)).rejects.toThrow('boom');
  });
});

describe('chunk', () => {
  it('splits into pieces of at most size', () => {
    expect(chunk([1, 2, 3, 4, 5], 2)).toEqual([[1, 2], [3, 4], [5]]);
    expect(chunk([], 3)).toEqual([]);
  });
});
