// Component gallery section (debug builds only): puts the Your devices stand-in in place of the real devices so the
// real screens show every state. #/dev/components?devices=<scenario> picks one at once (screenshots); the stand-in
// stays while you move around the app (no reload) and goes with "Use the real devices" or a reload.
import { useEffect, useState } from 'react';
import { KeyRound, MonitorSmartphone, Music2, Play } from 'lucide-react';
import { useLibrary } from '@/state/library';
import { usePlayer } from '@/state/player';
import { navigate } from '@/state/router';
import { Button, Card, Chip, SectionHeader, Toggle } from '../../components';
import { showRecoveryKey } from '../RecoveryKeySheet';
import { setDevicesStandIn } from '../source';
import { FAKE_SCENARIOS, FAKE_WRONG_KEY, FakeDevices, fakeRemoteTracks, type FakeScenario } from './fakeDevices';

const row = { display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center' } as const;

let fake: FakeDevices | undefined;
let offLibrary: (() => void) | undefined;
const SAMPLE = fakeRemoteTracks();
const isSample = (id: string) => SAMPLE.some((t) => t.id === id);

/** sample remote songs in the library store (not the database) while the stand-in is on */
function addSamples() {
  const merge = () => {
    const s = useLibrary.getState();
    if (SAMPLE.every((t) => s.tracks.some((x) => x.id === t.id))) return;
    useLibrary.setState({ tracks: [...s.tracks.filter((t) => !isSample(t.id)), ...SAMPLE], ready: true });
  };
  merge();
  offLibrary?.();
  offLibrary = useLibrary.subscribe(merge);
}

function removeSamples() {
  offLibrary?.();
  offLibrary = undefined;
  useLibrary.setState((s) => ({ tracks: s.tracks.filter((t) => !isSample(t.id)) }));
}

export function installStandIn(scenario: FakeScenario) {
  if (!fake) fake = new FakeDevices(scenario);
  else fake.scenario(scenario);
  setDevicesStandIn(fake);
  addSamples();
}

/** a sample song from the stand-in's phone in the player (paused), for Now Playing and the player bars */
function playSample(offline = false) {
  const t = SAMPLE.find((x) => x.ref.startsWith(offline ? 'dev-laptop/' : 'dev-phone/'))!;
  usePlayer.setState({ ...usePlayer.getState(), status: 'paused', track: t, queue: [t], index: 0, positionMs: 48_000, durationMs: t.durationMs });
}

export default function DevicesGallery({ initial }: { initial?: string }) {
  const [scenario, setScenario] = useState<FakeScenario | undefined>(() => (FAKE_SCENARIOS.some((s) => s.value === initial) ? (initial as FakeScenario) : undefined));
  const [failNext, setFailNext] = useState(false);

  useEffect(() => {
    if (scenario) installStandIn(scenario);
  }, [scenario]);
  useEffect(() => {
    if (fake) fake.failNext = failNext ? 'Could not reach the Host-Caster server' : undefined;
  }, [failNext]);

  return (
    <Card>
      <div style={{ display: 'grid', gap: 14 }}>
        <SectionHeader
          as="h3"
          title="Your devices (stand-in)"
          subtitle="Shows the real screens with sample devices. Pick a state, then open a screen."
        />
        <div style={row} role="group" aria-label="Your devices state">
          {FAKE_SCENARIOS.map((s) => (
            <Chip key={s.value} size="sm" selected={scenario === s.value} onClick={() => setScenario(s.value)}>
              {s.label}
            </Chip>
          ))}
        </div>
        <div style={row}>
          <Button size="sm" icon={MonitorSmartphone} onClick={() => navigate('/settings/devices')}>
            Settings page
          </Button>
          <Button size="sm" onClick={() => navigate('/library')}>
            Library
          </Button>
          <Button size="sm" onClick={() => navigate('/library/devices')}>
            Library, Your devices
          </Button>
          <Button size="sm" onClick={() => navigate('/library/devices/dev-phone')}>
            Phone (online)
          </Button>
          <Button size="sm" onClick={() => navigate('/library/devices/dev-laptop')}>
            Laptop (offline)
          </Button>
        </div>
        <div style={row}>
          <Button size="sm" icon={KeyRound} onClick={() => showRecoveryKey('K7QX-2M9T-HB4R-8WZD-N3PC-6FJV', 'setup')}>
            Recovery key sheet
          </Button>
          <Button size="sm" icon={Play} onClick={() => playSample()}>
            Remote song in the player
          </Button>
          <Button size="sm" icon={Music2} onClick={() => playSample(true)}>
            Offline remote song
          </Button>
          <Button
            size="sm"
            variant="ghost"
            onClick={() => {
              setScenario(undefined);
              setDevicesStandIn(undefined);
              removeSamples();
              fake = undefined;
            }}
          >
            Use the real devices
          </Button>
        </div>
        <Toggle label="The next action fails" description={`Wrong recovery key: ${FAKE_WRONG_KEY}`} checked={failNext} onChange={setFailNext} />
      </div>
    </Card>
  );
}
