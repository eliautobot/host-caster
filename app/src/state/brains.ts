import { create } from 'zustand';
import {
  deleteBrain,
  deleteSttProvider,
  deleteVoiceProvider,
  listBrains,
  listSttProviders,
  listVoices,
  saveBrain,
  saveSttProvider,
  saveVoiceProvider,
} from '@/core/db';
import type { Brain, SttProvider, VoiceProvider } from '@/core/types';
import { bindLive } from './live';

interface BrainsStore {
  brains: Brain[];
  voices: VoiceProvider[];
  /** speech-to-text providers (Settings, Speech to text) */
  stt: SttProvider[];
  ready: boolean;
  saveBrain: typeof saveBrain;
  removeBrain: typeof deleteBrain;
  saveVoice: typeof saveVoiceProvider;
  removeVoice: typeof deleteVoiceProvider;
  saveStt: typeof saveSttProvider;
  removeStt: typeof deleteSttProvider;
}

export const useBrains = create<BrainsStore>(() => ({
  brains: [],
  voices: [],
  stt: [],
  ready: false,
  saveBrain,
  removeBrain: deleteBrain,
  saveVoice: saveVoiceProvider,
  removeVoice: deleteVoiceProvider,
  saveStt: saveSttProvider,
  removeStt: deleteSttProvider,
}));

export const startBrainsStore = () => {
  const a = bindLive(listBrains, (brains) => useBrains.setState({ brains, ready: true }));
  const b = bindLive(listVoices, (voices) => useBrains.setState({ voices }));
  const c = bindLive(listSttProviders, (stt) => useBrains.setState({ stt }));
  return () => {
    a();
    b();
    c();
  };
};
