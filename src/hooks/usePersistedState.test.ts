import { describe, it, expect, beforeEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { usePersistedState } from './usePersistedState';

beforeEach(() => sessionStorage.clear());

describe('usePersistedState', () => {
  it('restores the value after the component is unmounted and mounted again', () => {
    const a = renderHook(() => usePersistedState('t:search', ''));
    act(() => a.result.current[1]('lovely'));
    a.unmount();
    const b = renderHook(() => usePersistedState('t:search', ''));
    expect(b.result.current[0]).toBe('lovely');
  });

  it('restores Dates as Dates and supports undefined', () => {
    const d = new Date(2026, 10, 14);
    const a = renderHook(() => usePersistedState<Date | undefined>('t:from', undefined));
    act(() => a.result.current[1](d));
    a.unmount();
    const b = renderHook(() => usePersistedState<Date | undefined>('t:from', undefined));
    expect(b.result.current[0]).toBeInstanceOf(Date);
    expect(b.result.current[0]?.getTime()).toBe(d.getTime());
    act(() => b.result.current[1](undefined));
    b.unmount();
    const c = renderHook(() => usePersistedState<Date | undefined>('t:from', undefined));
    expect(c.result.current[0]).toBeUndefined();
  });

  it('supports functional updates and keeps keys separate', () => {
    const a = renderHook(() => usePersistedState<'asc' | 'desc'>('t:dir', 'desc'));
    act(() => a.result.current[1](x => (x === 'asc' ? 'desc' : 'asc')));
    expect(a.result.current[0]).toBe('asc');
    const other = renderHook(() => usePersistedState('t:other', 'x'));
    expect(other.result.current[0]).toBe('x');
  });
});
