import { useEffect } from 'react';
import { create } from 'zustand';
import { focusWords, type StationFocus } from '@/core/radio/focus';
import { getFocus, onFocusChange } from '@/core/radio/focusStore';

interface FocusStore {
  /** each station's focus on this device: null = plays everything; missing = not read yet */
  byStation: Record<string, StationFocus | null>;
  /** a focus that ended by itself (none of its songs left): said once where the chips were */
  ended?: { stationId: string; words: string; at: number };
}

/** Stations that play only an artist or album (core/radio/focusStore.ts), for React. */
export const useFocusStore = create<FocusStore>(() => ({ byStation: {} }));

export const startFocusStore = () =>
  onFocusChange((c) =>
    useFocusStore.setState((s) => ({
      byStation: { ...s.byStation, [c.stationId]: c.focus ?? null },
      ended: c.why === 'ended' && c.was ? { stationId: c.stationId, words: focusWords(c.was), at: Date.now() } : c.focus ? undefined : s.ended,
    })),
  );

/** The station's focus on this device (read once, then kept up to date). */
export function useStationFocus(stationId: string | undefined): StationFocus | undefined {
  const f = useFocusStore((s) => (stationId ? s.byStation[stationId] : null));
  useEffect(() => {
    if (!stationId || f !== undefined) return;
    void getFocus(stationId).then((x) => useFocusStore.setState((s) => (s.byStation[stationId] !== undefined ? s : { byStation: { ...s.byStation, [stationId]: x ?? null } })));
  }, [stationId, f]);
  return f ?? undefined;
}

export function dismissFocusEnded(): void {
  useFocusStore.setState({ ended: undefined });
}
