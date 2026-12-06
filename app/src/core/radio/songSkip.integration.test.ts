// Real radio scheduler, player, hold runner, queue and airBreak. The adapters and
// recording clock are controlled so the same millisecond races are reproducible.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Track, AdapterEvents, VoiceClip, BreakLine } from '../types';
import { createEmitter } from '../util/emitter';
import { station, hosts } from './fixtures';
import type { PrepareInput, PreparedBreak } from './prepare';

const st = station({ shuffle: false, talkOverIntro: false, talkEvery: 4 });
const cast = hosts(2);
const tracks: Track[] = Array.from({length: 24}, (_, i) => ({
  id: String(i), title: 'Song ' + i, artist: 'Artist ' + i, source: 'local', ref: String(i),
  durationMs: i ? 400000 : 30000, album: '', playCount: 0, addedAt: 0, createdAt: 0, updatedAt: 0,
}));
const intro = 'Up next: Song 1.';
const chat = 'The venue opened its doors yesterday.';
const delay = (ms: number) => new Promise<void>(r => setTimeout(r, ms));
const tick = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const prepared = vi.fn();
let writing = 0, rendering = 0, failTrack = false;
const said: string[] = [], heard: string[] = [];
let stopClip: (()=>void) | undefined;
vi.mock('./queue', () => ({stationQueue: async () => ({ tracks }), playOrder: () => tracks}));
vi.mock('../api', () => ({reportNowPlaying: async () => undefined}));
vi.mock('../db', async orig => ({...await orig<typeof import('../db')>(), getStation:async()=>st,
  getSettings: async()=>({activeStationId:st.id}), addBreak:async(b: object)=>({...b,id:'log'})}));
vi.mock('../memory', async orig => ({...await orig<typeof import('../memory')>(), startMemory:vi.fn(),memoryOnPlay:vi.fn(),noteBreak:vi.fn()}));
vi.mock('../agent/headsup', () => ({headsUpWatch:{start:vi.fn(),stop:vi.fn()},pendingHeadsUps:async()=>[]}));
vi.mock('../actions/inbox',()=>({nextInboxTurn:async()=>undefined}));
vi.mock('./requests',async orig=>({...await orig<typeof import('./requests')>(),nextInboxAsk:async()=>undefined}));
vi.mock('./notionWrite',()=>({maybeNotionRecap:async()=>undefined}));
vi.mock('../context/sources', async orig=>({...await orig<typeof import('../context/sources')>(),markInboxUsed:async()=>undefined}));
vi.mock('./showMemory',async orig=>({...await orig<typeof import('./showMemory')>(), rememberAired:async({line}:{line:BreakLine})=>{heard.push(line.text)}}));
vi.mock('./chime',()=>({identChime:()=>new Blob()}));
vi.mock('../voice/device',()=>({stopDeviceSpeech:()=>stopClip?.()}));
vi.mock('../voice/voice',()=>({playClip:async(c:VoiceClip,_lang:unknown,confirm:()=>void)=>{
  if(c.kind!=='device') throw Error('expected test device');
  said.push(c.text);
  await new Promise<void>(resolve=>{
    const timer=setTimeout(()=>{stopClip=undefined;confirm();resolve()},100);
    stopClip=()=>{clearTimeout(timer);stopClip=undefined;resolve()};
  });
}}));
vi.mock('./prepare',()=>({
  warmUpBrains:async()=>undefined,loadLineup:async()=>cast,
  prepareBreak:async({songAfter,station:s}:PrepareInput):Promise<PreparedBreak>=>{
    prepared(songAfter?.id);
    const lines=[chat, 'Up next: '+songAfter?.title+'.'].map((text,i)=>({hostId:cast[i]!.id,text}));
    const clips=lines.map(({text}):VoiceClip=>({kind:'device',text,voiceId:'',rate:1,pitch:1}));
    await delay(writing); // intentionally ignores cancellation: some providers really do
    return {station:s, hosts:cast, lines,clips:[clips[0]!,delay(rendering).then(()=>clips[1]!)], songAfter,
      plan:{kind:'regular',topics:[],items:[],lines:2,intro:true,outro:false,mix:3},packet:{} as PreparedBreak['packet'],
      tookMs:writing,mode:'builtin'};
  }
}));
const {radio}=await import('./radio');
const {player}=await import('../player');
const events=createEmitter<AdapterEvents>();
player.registerAdapter({id:'test',canPlay:()=>true,load:async(t)=>{if(failTrack && t.id==='1') throw Error('source unavailable')},play:async()=>{},pause(){},seek(){},volume(){},on:events.on});
const end=()=>events.emit('ended',undefined);
async function start() { await radio.start(st.id); await tick(2); expect(prepared).toHaveBeenCalledWith('1'); }
beforeEach(()=>{vi.useFakeTimers();prepared.mockClear();writing=rendering=0;failTrack=false;player.setRepeat('off');st.talkOverIntro=false;said.length=heard.length=0;
  vi.spyOn(player,'playSting').mockResolvedValue();});
afterEach(()=>{radio.stop();vi.restoreAllMocks();vi.useRealTimers();});

describe('skip and recorded-song boundary',()=>{
 it.each([false,true])('unchanged handoff plays once; talk over intro = %s',async overlap=>{
   st.talkOverIntro=overlap;await start();end();await tick(2000);
   expect(said).toEqual([chat,intro]);expect(heard).toEqual(said);expect(player.state.track?.id).toBe('1');
 });
 it('Next just before the break never starts a booked hold',async()=>{
   await start();await player.next();await tick(2000);
   expect(player.state.track?.id).toBe('1');expect(said).toEqual([]);expect(player.state.holding).toBe(false);
 });
 it('skip in the preparation grace period: the ignored late result never airs',async()=>{
   writing=3000;await start();end();await tick(1500);await player.next();await tick(4000);
   expect(said).toEqual([]);expect(heard).toEqual([]);expect(player.state.track?.id).toBe('1');
 });
 it('naturally late over the intended track: keep banter, not “up next”',async()=>{
   writing=3400;await start();end();await tick(6000);
   expect(player.state.track?.id).toBe('1');expect(said).toEqual([chat]);expect(heard).toEqual([chat]);
 });
 it('skip the intended track just before the late recording arrives',async()=>{
   writing=3400;await start();end();await tick(3300);await player.next();await tick(3000);
   expect(player.state.track?.id).toBe('2');expect(said).toEqual([]);
 });
 it('jump away and back to the same song: never resurrect that late recording',async()=>{
   writing=3400;await start();end();await tick(3300);await player.jumpTo(2);await player.jumpTo(1);await tick(3000);
   expect(player.state.track?.id).toBe('1');expect(said).toEqual([]);
 });
 it('queue replacement with the same title while the last clip is loading',async()=>{
   rendering=1500;await start();end();await tick(1200);
   await player.playNext([{...tracks[1]!,id:'other-recording'}]);await tick(2000);
   expect(said).toEqual([chat]);expect(heard).toEqual([chat]);expect(player.state.track?.id).toBe('other-recording');
 });
 it('changing the next track mid-announcement stops audio and never confirms the interrupted line',async()=>{
   await start();end();await tick(850);expect(said).toEqual([chat,intro]);
   player.moveInQueue(2,1);expect(stopClip).toBeUndefined();await tick(1200);
   expect(heard).toEqual([chat]);expect(player.state.track?.id).toBe('2');
 });
 it('an unrelated queue append does not invalidate the handoff',async()=>{
   await start();end();await tick(500);await player.addToQueue([tracks[5]!]);await tick(1500);
   expect(heard).toEqual([chat,intro]);
 });
 it('an intro track that fails to start is not announced over its replacement',async()=>{
   failTrack=true;st.talkOverIntro=true;await start();end();await tick(2200);
   expect(player.state.track?.id).toBe('2');expect(said).toEqual([chat]);expect(heard).toEqual([chat]);
 });
 it('a slow handoff clip never holds the music in talk-over mode',async()=>{
   rendering=3500;st.talkOverIntro=true;await start();end();await tick(1000);
   expect(player.state.track?.id).toBe('1');expect(player.state.status).toBe('playing');
   await tick(4000);expect(said).toEqual([chat]);
 });
 it('skipping the song underneath late banter stops that voice immediately',async()=>{
   writing=3400;await start();end();await tick(3880);expect(said).toEqual([chat]);
   await player.next();expect(stopClip).toBeUndefined();await tick(2000);
   expect(player.state.track?.id).toBe('2');expect(heard).toEqual([]);
 });
 it('changing repeat to one between recording and playback suppresses the old next title',async()=>{
   await start();player.setRepeat('one');end();await tick(1900);
   expect(player.state.track?.id).toBe('0');expect(said).toEqual([chat]);
 });
 it('radio stopped while writing cannot leak the clip into a restarted station',async()=>{
   writing=2800;await start();end();await tick(500);radio.stop();
   await radio.start(st.id);await tick(4000);expect(said).toEqual([]);
 });
 it.each([false,true])('rapid synchronous Next bursts across the full break (overlap %s)',async overlap=>{
   // Boundaries include chime, either side of speech start/end, gaps, and post-break.
   for(const ms of [0,1,449,450,451,499,549,550,551,809,810,811,849,909,910,911,1200,1400]){
     for(const count of [1,2,4,12]){
       radio.stop();st.talkOverIntro=overlap;prepared.mockClear();said.length=heard.length=0;
       await start();end();await tick(ms);
       const held=player.state.holding, startIndex=player.state.index;
       const expected=startIndex+count-(held && startIndex===1?1:0);
       const atSkip=[...said], doneAtSkip=[...heard];
       await Promise.all(Array.from({length:count},()=>player.next()));
       await tick(2200);
       expect({id:player.state.track?.id,said,heard},'offset '+ms+' count '+count).toEqual({id:String(expected),said:atSkip,heard:doneAtSkip});
       expect(player.state.status).toBe('playing');expect(player.state.ducked).toBe(false);
     }
   }
 });
});
