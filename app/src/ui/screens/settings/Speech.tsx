import { useEffect, useState } from 'react';
import { Cloud, Globe, HardDrive, Monitor, Plus, Smartphone } from 'lucide-react';
import { checkProviders } from '@/core/ai/check';
import { isDesktop, isNative } from '@/core/native';
import { pickEars, sttModel } from '@/core/stt';
import type { SttProvider } from '@/core/types';
import { useBrains } from '@/state/brains';
import { Badge, Button } from '../../components';
import { SttSheet } from '../../radio/settings/SttSheet';
import { useMyDeviceId, useRunsOnText } from '../../radio/settings/RunsOn';
import { PlaceOffer, ProviderStatus } from '../../radio/settings/ModelPlace';
import { DevicesEars, ownLabel, ThisDeviceEars, useOwnRecognizer, useThisDeviceChoice } from '../../radio/settings/EarsChoice';
import '../../radio/forms.css';
import '../../radio/settings/models.css';

/** Speech to text: what turns your words into text on calls, per device. */
export default function Speech() {
  const providers = useBrains((s) => s.stt);
  const saveStt = useBrains((s) => s.saveStt);
  const choice = useThisDeviceChoice();
  const [sheet, setSheet] = useState<{ provider?: SttProvider } | null>(null);
  const runsOnText = useRunsOnText('stt');
  const me = useMyDeviceId();
  const recognizer = useOwnRecognizer();
  // a cheap check of the local speech servers when the page opens: the cards say how this device reaches them
  const localKey = providers.map((p) => `${p.id}@${p.baseUrl}@${p.runsOn?.deviceId}`).join(',');
  useEffect(() => {
    void checkProviders('stt', providers);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [localKey, me]);
  const pick = recognizer === undefined ? undefined : pickEars({ choice, providers, recognizer, me });
  const listensHere = (id: string) => pick?.kind === 'stt' && pick.provider.id === id;
  const OwnIcon = isDesktop ? Monitor : isNative ? Smartphone : Globe;

  return (
    <div className="aw-fsec__body">
      <ThisDeviceEars />
      <div className="aw-entries">
        <div className="aw-entry">
          <span className="aw-preset__icon">
            <OwnIcon aria-hidden />
          </span>
          <div className="aw-entry__text">
            <p className="aw-entry__title">{isDesktop ? 'This computer' : isNative ? 'This phone' : 'This browser'}</p>
            <p className="aw-entry__meta">
              {recognizer === false
                ? isDesktop
                  ? 'No speech recognition of its own: add an engine below'
                  : 'No speech recognition in this browser'
                : `${ownLabel('this', true)}, free`}
            </p>
          </div>
          {recognizer !== undefined && (
            <Badge tone={pick?.kind === 'phone' && recognizer ? 'ok' : 'neutral'}>{pick?.kind === 'phone' && recognizer ? 'Listening here' : recognizer ? 'Ready' : 'Unavailable'}</Badge>
          )}
        </div>
        {providers.map((p) => {
          const Icon = p.kind === 'openai' ? Cloud : HardDrive;
          return (
            <div key={p.id} className="aw-entry" data-stt={p.id}>
              <span className="aw-preset__icon">
                <Icon aria-hidden />
              </span>
              <div className="aw-entry__col">
                <button type="button" className="aw-entry__text aw-entry__open" onClick={() => setSheet({ provider: p })}>
                  <p className="aw-entry__title">{p.name}</p>
                  <p className="aw-entry__meta aw-truncate">
                    {`${sttModel(p)} · ${runsOnText(p) ?? (p.kind === 'openai' ? 'cloud' : 'self-hosted')}`}
                  </p>
                </button>
                <div className="aw-entry__extra">
                  {listensHere(p.id) && (
                    <span className="aw-entry__badge">
                      <Badge tone="ok">Listening here</Badge>
                    </span>
                  )}
                  <ProviderStatus kind="stt" provider={p} providers={providers} />
                  <PlaceOffer kind="stt" provider={p} onPlace={async (deviceId) => void (await saveStt({ ...p, runsOn: { deviceId } }))} />
                </div>
              </div>
              <Button size="sm" onClick={() => setSheet({ provider: p })}>
                Edit
              </Button>
            </div>
          );
        })}
      </div>
      <div>
        <Button variant="primary" icon={Plus} onClick={() => setSheet({})}>
          Add a speech-to-text engine
        </Button>
      </div>
      <DevicesEars />
      <p className="aw-field__hint">
        Your words are recorded only while it is your turn on a call, and go only to the engine you pick
        {providers.some((p) => p.runsOn?.deviceId) ? ', through your own computer when it runs there (end-to-end encrypted)' : ''}.
        {pick?.kind === 'phone' && recognizer === false && providers.length === 0 ? ' Until you add one, you type your side of a call here.' : ''}
      </p>
      <SttSheet open={sheet !== null} provider={sheet?.provider} onClose={() => setSheet(null)} />
    </div>
  );
}
