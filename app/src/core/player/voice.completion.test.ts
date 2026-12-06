// A resolved play() is not evidence that the listener heard the line: stop() also resolves it.
import { afterEach, expect, it, vi } from 'vitest';
import { VoiceChannel } from './voice';

class TestAudio extends EventTarget {
  constructor() { super(); current=this; }
  setAttribute() {} pause() {} play() { return Promise.resolve(); }
}
let current: TestAudio;
afterEach(()=>vi.unstubAllGlobals());
it('confirms natural clip completion exactly once; stop, errors and late events never confirm it',async()=>{
  vi.stubGlobal('Audio',TestAudio);
  const channel=new VoiceChannel(null,()=>{});
  const confirm=vi.fn();
  const stopped=channel.play('clip-1',confirm);
  channel.stop(); await stopped;
  current.dispatchEvent(new Event('ended'));
  expect(confirm).not.toHaveBeenCalled();
  const failed=channel.play('clip-2',confirm);
  current.dispatchEvent(new Event('error'));
  await expect(failed).rejects.toThrow('could not be played');
  current.dispatchEvent(new Event('ended'));
  expect(confirm).not.toHaveBeenCalled();
  const played=channel.play('clip-3',confirm);
  current.dispatchEvent(new Event('ended')); await played;
  current.dispatchEvent(new Event('ended'));
  expect(confirm).toHaveBeenCalledTimes(1);
});

it('stopping while Web Audio is resuming never starts the delayed clip',async()=>{
  let resume!:()=>void;
  const play=vi.spyOn(TestAudio.prototype,'play');
  vi.stubGlobal('Audio', TestAudio);
  const graph={supported:true,route:()=>{},resume:()=>new Promise<void>(r=>{resume=r})};
  const channel=new VoiceChannel(graph as unknown as import('./graph').AudioGraph,()=>{},()=>1);
  const confirm=vi.fn();
  const done=channel.play('blob:slow',confirm);
  channel.stop();resume();await done;
  expect(play).not.toHaveBeenCalled();expect(confirm).not.toHaveBeenCalled();
  play.mockRestore();
});
