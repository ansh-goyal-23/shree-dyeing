/**
 * Supabase/PostgREST returns at most 1000 rows per request (the project's
 * max-rows setting). A plain `.select('*')` on a bigger table silently
 * returns only the first 1000 rows -- no error -- so totals and per-row
 * lookups go wrong without anyone noticing. Use this for every "load the
 * whole table" read.
 *
 * `build` must return a FRESH query each call and must include a
 * deterministic ORDER BY (ending in a unique column such as id), otherwise
 * rows can repeat or be skipped across pages.
 */
export const PAGE_SIZE = 1000;

export async function fetchAllRows<T>(
  build: () => { range: (from: number, to: number) => PromiseLike<{ data: T[] | null; error: unknown }> },
  pageSize: number = PAGE_SIZE,
): Promise<T[]> {
  const out: T[] = [];
  for (let from = 0; ; from += pageSize) {
    const { data, error } = await build().range(from, from + pageSize - 1);
    if (error) throw error;
    const rows = data || [];
    out.push(...rows);
    if (rows.length < pageSize) break;
  }
  return out;
}

/** Split a long id list so `.in()` filters stay under URL-length limits. */
export function chunk<T>(arr: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}
