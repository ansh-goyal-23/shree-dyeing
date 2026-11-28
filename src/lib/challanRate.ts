// Rate helpers for a challan line. The rate is normally looked up (the client's
// rate table, or yarn cost + the tier's overhead for a tiered client), but the
// challan maker can always type over it -- e.g. when an order was agreed at an
// older or newer rate sheet than the one stored in the software.

const r2 = (v: number) => Math.round(v * 100) / 100;

/** Tiered client: the list rate for a line = yarn cost (0 if unknown) + the tier's overhead. */
export function tierListRate(yarnCost: number | null | undefined, overhead: number): number {
  return r2((Number(yarnCost) || 0) + (Number(overhead) || 0));
}

/** True when the rate on the line differs from the looked-up list rate (so it was typed by hand). */
export function isRateEdited(listRate: number | null | undefined, rate: number): boolean {
  if (listRate == null) return false;
  return Math.abs(listRate - (Number(rate) || 0)) > 0.005; // rates are in paise: half a paisa is "same"
}

/**
 * Tiered client, rate typed by hand: keep the snapshot's "rate = yarn_cost + overhead_rate"
 * true by recording the overhead that was actually charged. Returns null when it can't be
 * worked out (no yarn cost on the line, or no rate typed) -- the caller then leaves the
 * overhead snapshot as it was.
 */
export function effectiveOverhead(rate: number, yarnCost: number | null | undefined): number | null {
  if (yarnCost == null || !(rate > 0)) return null;
  return r2(rate - yarnCost);
}
