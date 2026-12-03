// The station's track list (Up next) while a station is on air: the search "Play only an artist or album" and the
// chips. Streams and any-music-app stations have no focus, so nothing shows for them.
import { canFocus } from '@/core/radio/focus';
import { useRadio } from '@/state/radio';
import { useStation } from '@/state/stations';
import { FocusChips } from './FocusChips';
import { FocusSearch } from './FocusSearch';
import './focus.css';

export function StationFocusPanel() {
  const stationId = useRadio((r) => (r.onAir ? r.stationId : undefined));
  const station = useStation(stationId);
  if (!station || !canFocus(station)) return null;
  return (
    <section className="aw-focus-panel" aria-label={`Play only an artist or album on ${station.name}`}>
      <FocusSearch station={station} />
      <FocusChips station={station} />
    </section>
  );
}
