import { describe, it, expect } from 'vitest';
import { tierListRate, isRateEdited, effectiveOverhead } from './challanRate';

describe('challan rate helpers', () => {
  it('list rate for a tier is yarn cost plus overhead', () => {
    expect(tierListRate(160, 110)).toBe(270);
    expect(tierListRate(null, 150)).toBe(150); // no yarn cost on file counts as 0
  });

  it('flags a rate as edited only when it differs from the list rate', () => {
    expect(isRateEdited(270, 270)).toBe(false);
    expect(isRateEdited(270, 270.004)).toBe(false);
    expect(isRateEdited(270, 260)).toBe(true);
    expect(isRateEdited(null, 260)).toBe(false); // nothing to compare with
  });

  it('records the overhead actually charged when the rate is typed over', () => {
    expect(effectiveOverhead(255, 160)).toBe(95);
    expect(effectiveOverhead(0, 160)).toBeNull();
    expect(effectiveOverhead(255, null)).toBeNull();
  });
});
