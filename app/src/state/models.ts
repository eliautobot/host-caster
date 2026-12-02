// Models on the person's devices, for React: each provider's status on this device (core/ai/status.ts) and this
// device's "Let my other devices use the models on this computer" switch (core/devices/modelShare.ts).
import { create } from 'zustand';
import { allModelStatuses, onModelStatus, type ModelStatus } from '@/core/ai/status';
import { modelShare, type ModelShareState } from '@/core/devices/modelShare';

interface ModelsStore {
  /** by '<kind>:<id>' */
  statuses: Record<string, ModelStatus>;
  share: ModelShareState;
}

const snapshot = () => Object.fromEntries(allModelStatuses().map((s) => [`${s.kind}:${s.id}`, s.status]));

export const useModels = create<ModelsStore>(() => ({ statuses: snapshot(), share: modelShare.state }));

onModelStatus(() => useModels.setState({ statuses: snapshot() }));
modelShare.on((share) => useModels.setState({ share }));
