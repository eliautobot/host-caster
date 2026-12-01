// The tuned station: what this device plays wins over the synced "last started on any device" (settings.activeStationId).
import { describe, expect, it } from 'vitest';
import { tunedStationId } from './stations';

describe('tunedStationId', () => {
  it('is the station this device plays while its radio is on, whatever another device started since', () => {
    expect(tunedStationId({ onAir: true, stationId: 'gym' }, 'work')).toBe('gym');
  });

  it('is the last station started on any device while this one plays nothing', () => {
    expect(tunedStationId({ onAir: false, stationId: 'gym' }, 'work')).toBe('work');
    expect(tunedStationId({ onAir: false }, 'work')).toBe('work');
    expect(tunedStationId({ onAir: false }, undefined)).toBeUndefined();
  });
});
