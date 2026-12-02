// Settings > Your devices, this device (the desktop or phone app): "Let my other devices use the models on this
// computer". Apart from music sharing; on unless turned off; it matters once a brain, voice or speech-to-text
// provider is set to run here (Runs on).
import { modelShare } from '@/core/devices/modelShare';
import { isDesktop } from '@/core/native';
import { useModels } from '@/state/models';
import { Toggle, toast } from '../../components';

export function ModelsShare() {
  const share = useModels((s) => s.share);
  if (!share.canServe) return null;
  const where = isDesktop ? 'computer' : 'phone';
  const set = (on: boolean) =>
    void modelShare.setEnabled(on).catch((err: unknown) => toast.error('Could not change it', err instanceof Error ? err.message : String(err)));
  return (
    <div className="aw-devs-me__share" data-models-share>
      <Toggle
        label={`Let my other devices use the models on this ${where}`}
        description={`Brains, voices and speech to text set to run on this ${where} work on your other devices too, also away from home, while Host-Caster is open here. End-to-end encrypted.`}
        checked={share.enabled}
        onChange={set}
      />
      {share.enabled && (
        <p className="aw-devs-me__stat" aria-live="polite">
          {share.placed
            ? `${share.placed} ${share.placed === 1 ? 'model runs' : 'models run'} on this ${where}`
            : `Nothing is set to run on this ${where} yet. Pick "Runs on" for a model in Settings, Brains or Voices.`}
          {share.active > 0 && <span className="aw-devs-me__live">{share.active === 1 ? ' · Answering another device now' : ` · Answering ${share.active} requests now`}</span>}
        </p>
      )}
    </div>
  );
}
