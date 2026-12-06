import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db, deleteStation, initDb } from '../db';
import { clearAccountData } from '../db/account';
import type { BreakLine } from '../types';
import { hosts, NOW, packet, station } from './fixtures';
import { buildScriptPrompt, buildTurnPrompt } from './prompt';
import { parseScript, parseTurn } from './script';
import { isOpen, manageShow, publicShow, readShow, rememberAired, selectShow, showInstructions, privateOverlap, type ShowBrief } from './showMemory';
import { planBreak } from './planner';
const st=station(), cast=hosts(2), a=cast[0]!, b=cast[1]!, ids=cast.map(h=>h.id);
const day=86400000, question=b.name+', what stands out to you about the drums?', reply='The silence just before the snare lands.';
const row=(line:BreakLine,index=0,show='morning',at=NOW,brief?:ShowBrief)=>rememberAired({station:st.id,show,index,at,cast,line,publicTalk:true,brief});
const read=()=>readShow(st.id);
const plan={...planBreak(st,packet(),[],{now:NOW}),kind:'regular' as const,items:[],callIn:undefined,rundown:false};
beforeEach(async()=>{await db.delete();await initDb();});
describe('show continuity on air',()=>{
  it('exact attributed question survives a song; writing either script does not close it; only the aired answer does',async()=>{
    await row({hostId:a.id,text:question});
    const brief=selectShow(await read(),ids,NOW+60000);
    expect(brief.question?.text).toBe(question);
    const ctx=packet({showBrief:brief});
    for(const p of [buildScriptPrompt(st,cast,plan,ctx),buildTurnPrompt(st,cast,b,plan,ctx,[],0)]) {
      expect(p.user).toContain(question);expect(p.user).toContain('"to":"'+b.name+'"');
    }
    const [draft]=parseScript(JSON.stringify({lines:[{host:b.name,text:reply+' [show:reply]'}]}),cast);
    expect(draft).toMatchObject({hostId:b.id,text:reply,showCue:'reply'});
    expect(isOpen((await read())[0]!,NOW+60001)).toBe(true);
    await row(draft!,0,'next',NOW+60002,brief);
    expect(selectShow(await read(),ids,NOW+60003).question).toBeUndefined();
    expect((await read()).find(x=>x.text===reply)?.replyTo).toBe(brief.question?.id);
  });
  it('does not close from a generic reaction, the wrong speaker, or a stale draft after a correction',async()=>{
    await row({hostId:a.id,text:question});const brief=selectShow(await read(),ids,NOW);
    await row({hostId:b.id,text:'Right, great song.'},1);
    await row({hostId:a.id,text:reply,showCue:'reply'},2);
    expect(selectShow(await read(),ids,NOW).question?.text).toBe(question);
    await manageShow(st.id,brief.question!.id,'correct','Jules, which instrument is that?',NOW);
    await row({hostId:b.id,text:reply,showCue:'reply'},3,'morning',NOW+1,brief);
    await row({hostId:b.id,text:reply,showCue:'reply'},0,'later',NOW+1,brief);
    expect(selectShow(await read(),ids,NOW+2).question?.text).toContain('which instrument');
  });
  it('keeps a promise with the speaker and expires short-term threads; a listener-facing question is not a co-host question',async()=>{
    await row({hostId:b.id,text:'What are you listening to?'});
    expect(selectShow(await read(),ids,NOW).question).toBeUndefined();
    await row({hostId:b.id,text:'After this song I’ll explain the backbeat.',showCue:'promise'},1);
    const q=selectShow(await read(),ids,NOW).question!;
    expect(q.to).toBe(b.id);expect(isOpen(q,NOW+4*3600000)).toBe(false);
    expect(isOpen({...q,day:'yesterday'},NOW)).toBe(false);
  });
  it('remembers a grounded detail and shared days across months without changing host identity; does not recall a missing cast member',async()=>{
    const detail='I always listen for the drum fill first.';
    await row({hostId:a.id,text:question});await row({hostId:b.id,text:detail,showCue:'detail'},1);
    const nextMonth=NOW+31*day;
    await row({hostId:a.id,text:'Good to be back.'},0,'later',nextMonth);
    await row({hostId:b.id,text:'Welcome back.'},1,'later',nextMonth);
    const entries=await read();expect(entries.find(x=>x.sharedDays)?.sharedDays).toBe(2);
    const brief=selectShow(entries,ids,nextMonth,'drum fill');
    expect(brief.memory).toMatchObject({speaker:b.id,partner:a.id,text:detail,quote:detail});
    expect(selectShow(entries,[a.id],nextMonth,'drum fill').memory).toBeUndefined();
    await row({hostId:a.id,text:'You always hear the fill before I do.',showCue:'recall'},2,'later',nextMonth,brief);
    expect(selectShow(await read(),ids,nextMonth,'drum fill').memory?.id).not.toBe(brief.memory?.id);
    expect((await db.hosts.get(b.id))?.style).toBe(b.style);
  });
  it('keeps, corrects and forgets a memory without rewriting its evidence or restoring a forgotten quote',async()=>{
    await row({hostId:b.id,text:'I notice quiet endings.'});
    await manageShow(st.id,'morning:0','keep','',NOW);
    await manageShow(st.id,'morning:0','correct','I notice bass lines.',NOW);
    const brief=selectShow(await read(),ids,NOW+day);
    expect(brief.memory?.quote).toBe('I notice quiet endings.');
    expect(showInstructions(brief,cast)).not.toContain('quiet endings');
    expect(showInstructions(brief,cast)).toContain('bass lines');
    await expect(manageShow(st.id,'morning:0','correct','My password is private.',NOW)).rejects.toThrow();
    await manageShow(st.id,'morning:0','forget','',NOW);
    expect(await read()).toEqual([]);
  });
  it('isolates stations, deletes with the station, and clears on an account reset',async()=>{
    await row({hostId:a.id,text:question});
    expect(await readShow('other')).toEqual([]);
    await deleteStation(st.id);expect(await read()).toEqual([]);
    await row({hostId:a.id,text:question});expect(await read()).toEqual([]);
    await db.stations.put(st);await row({hostId:a.id,text:question});await clearAccountData();expect(await read()).toEqual([]);
  });
  it('refuses private breaks, sensitive content and tagged listener items, and detects private overlap',async()=>{
    expect(publicShow(plan)).toBe(true);
    expect(publicShow({...plan,kind:'callin'})).toBe(false);
    expect(publicShow({...plan,items:[{segment:'email',key:'m'}]})).toBe(false);
    expect(privateOverlap('It sounds like the Riverside rehearsal was cancelled.',packet({notes:['Riverside rehearsal was cancelled']}))).toBe(true);
    await row({hostId:a.id,text:'My password is secret.',showCue:'detail'});
    await row({hostId:a.id,text:'I usually enjoy this.',items:['L'],showCue:'detail'});
    await rememberAired({station:st.id,cast,at:NOW,index:0,show:'s',line:{hostId:a.id,text:question},publicTalk:false});
    expect(await read()).toEqual([]);
  });
  it('does not count replayed events twice or create a shared occasion before both hosts speak',async()=>{
    await row({hostId:a.id,text:question});await row({hostId:a.id,text:question});
    expect(await read()).toHaveLength(1);
    await row({hostId:b.id,text:reply,showCue:'reply'},1);
    await row({hostId:b.id,text:reply,showCue:'reply'},1);
    expect((await read()).filter(e=>e.sharedDays)).toHaveLength(1);
    expect((await read()).filter(e=>e.replyTo)).toHaveLength(1);
  });
  it('never voices tags or borrows a tag from another speaker in turn-by-turn dialogue',()=>{
    const cue=vi.fn();
    expect(parseTurn(reply+' [show:detail]\n'+a.name+': Spurious. [show:reply]',b,cast,[],cue)).toBe(reply);
    expect(cue.mock.calls).toEqual([['detail']]);
    expect(parseScript(JSON.stringify([{host:b.name,text:reply+' [show:madeup]'}]),cast)[0]).toEqual({hostId:b.id,text:reply});
  });
});

it('recognizes an explicitly directed two-host question without demanding a name, including in another language',async()=>{
  const [line]=parseScript(JSON.stringify([{host:a.name,text:'Ce ai auzit în refren? [show:ask]'}]),cast);
  await row(line!);
  expect(selectShow(await read(),ids,NOW).question).toMatchObject({speaker:a.id,to:b.id,text:'Ce ai auzit în refren?'});
});
it('a heard same-day host detail can be used without creating a recurring recap',async()=>{
  await row({hostId:b.id,text:'I like hearing the bow scrape.',showCue:'detail'});
  const brief=selectShow(await read(),ids,NOW);
  expect(brief.recent?.name).toBe(b.name);
  await row({hostId:a.id,text:'That bow scrape is right up your alley.',showCue:'recall'},0,'later',NOW+1000,brief);
  expect(selectShow(await read(),ids,NOW+1100).recent).toBeUndefined();
});

it('does not turn a solo assertion of a shared occasion into lasting relationship evidence',async()=>{
  await row({hostId:a.id,text:'Our first show together!',showCue:'occasion'});
  const entries=await read();
  expect(entries.map(e=>e.kind)).toEqual(['line']);
  expect(selectShow(entries,ids,NOW+day).memory).toBeUndefined();
});

it('a co-host can answer an aired question AND open another one on the same line',async()=>{
 await row({hostId:a.id,text:question});
 const [next]=parseScript(JSON.stringify([{host:b.name,text:'The snare. '+a.name+', did you hear that echo? [show:reply] [show:ask]'}]),cast);
 await row(next!,1);
 const entries=await read();expect(entries.find(e=>e.text===question)?.answeredBy).toBe('morning:1');
 expect(selectShow(entries,ids,NOW).question?.to).toBe(a.id);
});
