import { useCallback, useState, type Dispatch, type SetStateAction } from 'react';

/**
 * useState that survives leaving and re-entering the page (e.g. filter a list,
 * open a record, press Back). Stored in sessionStorage: it lasts for this
 * browser tab only, so a fresh visit tomorrow still starts clean.
 * Date values round-trip correctly. Storage failures fall back to plain state.
 */
const replacer = function (this: Record<string, unknown>, key: string, value: unknown) {
  const raw = this[key];
  return raw instanceof Date ? { $date: raw.getTime() } : value;
};
const reviver = (_key: string, value: unknown) =>
  value && typeof value === 'object' && '$date' in (value as object)
    ? new Date((value as { $date: number }).$date)
    : value;

export function usePersistedState<T>(key: string, initial: T): [T, Dispatch<SetStateAction<T>>] {
  const storageKey = `persist:${key}`;
  const [value, setValue] = useState<T>(() => {
    try {
      const raw = sessionStorage.getItem(storageKey);
      if (raw !== null) return JSON.parse(raw, reviver) as T;
    } catch { /* ignore */ }
    return initial;
  });

  const set = useCallback<Dispatch<SetStateAction<T>>>(
    next => {
      setValue(prev => {
        const resolved = typeof next === 'function' ? (next as (p: T) => T)(prev) : next;
        try {
          if (resolved === undefined) sessionStorage.removeItem(storageKey);
          else sessionStorage.setItem(storageKey, JSON.stringify(resolved, replacer));
        } catch { /* ignore */ }
        return resolved;
      });
    },
    [storageKey],
  );

  return [value, set];
}
