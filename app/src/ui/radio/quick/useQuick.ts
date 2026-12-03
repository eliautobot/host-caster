// React side of the quick answers (core/tracker/quick.ts): the state, kept items while they animate out, and
// whether the listener asked for less motion.
import { useEffect, useReducer, useRef, useSyncExternalStore } from 'react';
import { quickEvents, quickState, type QuickState } from '@/core/tracker/quick';

export function useQuick(): QuickState {
  return useSyncExternalStore((cb) => quickEvents.on('change', cb), quickState);
}

export function useReducedMotion(): boolean {
  return useSyncExternalStore(
    (cb) => {
      const m = typeof matchMedia === 'function' ? matchMedia('(prefers-reduced-motion: reduce)') : undefined;
      m?.addEventListener('change', cb);
      return () => m?.removeEventListener('change', cb);
    },
    () => (typeof matchMedia === 'function' ? matchMedia('(prefers-reduced-motion: reduce)').matches : false),
  );
}

export interface Present<T> {
  key: string;
  item: T;
  /** gone from the list: it plays its exit, then is dropped */
  leaving: boolean;
}

/** The list plus the items that just left (in their old place) for `ms`, so they can animate out. */
export function usePresence<T>(items: readonly T[], keyOf: (t: T) => string, ms: number): Present<T>[] {
  const [, rerender] = useReducer((n: number) => n + 1, 0);
  const prev = useRef<Present<T>[]>([]);
  /** keys whose exit has played */
  const over = useRef(new Set<string>());
  const timers = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  const now = new Map(items.map((t) => [keyOf(t), t]));
  const order = items.map(keyOf);
  const out: Present<T>[] = [];
  const emitted = new Set<string>();
  let next = 0;
  const emitUpTo = (stop?: string) => {
    while (next < order.length) {
      const k = order[next++]!;
      if (emitted.has(k)) continue;
      emitted.add(k);
      out.push({ key: k, item: now.get(k)!, leaving: false });
      if (k === stop) return;
    }
  };
  for (const p of prev.current) {
    if (now.has(p.key)) emitUpTo(p.key);
    else if (!over.current.has(p.key)) out.push({ ...p, leaving: true });
  }
  emitUpTo();
  for (const k of order) over.current.delete(k);
  prev.current = out;

  useEffect(() => {
    for (const p of out) {
      const t = timers.current.get(p.key);
      if (!p.leaving) {
        if (t) clearTimeout(t);
        timers.current.delete(p.key);
      } else if (!t) {
        timers.current.set(
          p.key,
          setTimeout(() => {
            timers.current.delete(p.key);
            over.current.add(p.key);
            rerender();
          }, ms),
        );
      }
    }
  });
  useEffect(
    () => () => {
      for (const t of timers.current.values()) clearTimeout(t);
    },
    [],
  );
  return out;
}
