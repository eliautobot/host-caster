import { create } from 'zustand';
import { deleteStation, listStations, saveStation } from '@/core/db';
import type { Draft, Station } from '@/core/types';
import { bindLive } from './live';
import { useRadio } from './radio';
import { useSettings } from './settings';

interface StationsStore {
  stations: Station[];
  ready: boolean;
  save(station: Draft<Station> | Station): Promise<Station>;
  remove(id: string): Promise<void>;
}

export const useStations = create<StationsStore>(() => ({
  stations: [],
  ready: false,
  save: saveStation,
  remove: deleteStation,
}));

export const useStation = (id: string | undefined) => useStations((s) => s.stations.find((x) => x.id === id));

/**
 * The station this device is tuned to: the one its radio plays, else settings.activeStationId (synced: the last one
 * started on any of the account's devices). Another device starting a station never changes what this one shows while
 * its own radio is on.
 */
export function tunedStationId(radio: { onAir: boolean; stationId?: string }, activeStationId: string | undefined): string | undefined {
  return (radio.onAir && radio.stationId) || activeStationId;
}

export function useTunedStationId(): string | undefined {
  const activeId = useSettings((s) => s.settings.activeStationId);
  const playing = useRadio((r) => (r.onAir ? r.stationId : undefined));
  return tunedStationId({ onAir: Boolean(playing), stationId: playing }, activeId);
}

/** The tuned station (useTunedStationId), else the first one. */
export function useActiveStation(): Station | undefined {
  const id = useTunedStationId();
  return useStations((s) => s.stations.find((x) => x.id === id) ?? s.stations[0]);
}

export const startStationsStore = () =>
  bindLive(listStations, (stations) => useStations.setState({ stations, ready: true }));
