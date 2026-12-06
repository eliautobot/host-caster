import { expect, it, vi } from 'vitest';
const bridge=vi.hoisted(()=>({speak:vi.fn(),getSupportedVoices:vi.fn(),stop:vi.fn(async()=>{})}));
vi.mock('@capacitor-community/text-to-speech',()=>({QueueStrategy:{Flush:0},TextToSpeech:bridge}));
import {nativeTts} from './tts';
it('skip while Android is looking up a voice: it never enqueues the obsolete line',async()=>{
  let ready!:()=>void;
  bridge.getSupportedVoices.mockImplementation(()=>new Promise(resolve=>{ready=()=>resolve({voices:[{voiceURI:'voice'}]})}));
  const completed=vi.fn();
  const done=nativeTts.speak({text:'Up next: Dreams.',voiceId:'voice',onCompleted:completed});
  await nativeTts.stop();ready();await done;
  expect(bridge.speak).not.toHaveBeenCalled();expect(completed).not.toHaveBeenCalled();
});
it('stopping during native engine initialization cancels the scheduled speech retry',async()=>{
  vi.useFakeTimers();
  try {
    bridge.speak.mockRejectedValueOnce(Object.assign(new Error('not yet initialized'),{code:'UNAVAILABLE'}));
    const done=nativeTts.speak({text:'Up next: Song B'});
    await vi.advanceTimersByTimeAsync(100);await nativeTts.stop();
    await vi.advanceTimersByTimeAsync(1000);await done;
    expect(bridge.speak).toHaveBeenCalledTimes(1);
  } finally {vi.useRealTimers()}
});
