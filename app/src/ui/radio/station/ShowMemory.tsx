import { useEffect, useState } from 'react';
import { liveQuery } from 'dexie';
import { dayKey } from '@/core/memory/text';
import { isOpen, manageShow, readShow, type ShowEntry } from '@/core/radio/showMemory';
import { Button, Sheet, TextField } from '../../components';
import { runAction } from '../../actions';

export function ShowMemory({station,open,close}:{station:string;open:boolean;close:()=>void}) {
  const [entries,setEntries]=useState<ShowEntry[]>([]);
  const [error,setError]=useState('');
  const [editing,setEditing]=useState('');
  const [draft,setDraft]=useState('');
  const [now,setNow]=useState(Date.now);
  useEffect(()=>{
    setEditing(''); setEntries([]); setError('');
    if(!open) return;
    setNow(Date.now());
    const tick=setInterval(()=>setNow(Date.now()),60000);
    const sub=liveQuery(()=>readShow(station)).subscribe({next:setEntries,error:()=>setError('Could not read show memory on this device.')});
    return ()=>{sub.unsubscribe();clearInterval(tick);};
  },[station,open]);
  const row=(e:ShowEntry)=>{
    const change=(a:'correct'|'close'|'forget'|'keep')=>runAction(async()=>{
      await manageShow(station,e.id,a,draft); setEditing('');
    });
    return <article key={e.id} style={{paddingBlock:12,borderBottom:'1px solid var(--border)'}}>
      <strong>{e.name}</strong>{e.kind==='question' && e.toName ? ' → '+e.toName : e.partnerName && e.kind==='occasion' ? ' with '+e.partnerName : ''} · <small>{e.day} · {e.kind==='question'||e.kind==='promise'?(e.answeredBy?'Closed':isOpen(e,now)?'Open '+e.kind:'Expired '+e.kind):e.kind==='occasion'?'Shared occasion':e.kind==='detail'?'Host detail':'Aired line'}{e.sharedDays?' · '+e.sharedDays+' show day'+(e.sharedDays===1?'':'s')+' together':''}{e.kept?' · Kept':''}</small>
      {editing===e.id ? <><TextField label="Correct memory" value={draft} maxLength={500} onChange={setDraft}/><Button onClick={()=>change('correct')}>Save correction</Button><Button variant="ghost" onClick={()=>setEditing('')}>Cancel</Button></> : <p>{e.text}</p>}
      <details><summary>Why saved?</summary><p>From a completed on-air line on this device: “{e.quote}”</p></details>
      <div className="aw-hstack" style={{flexWrap:'wrap'}}>
        <Button variant="ghost" onClick={()=>{setDraft(e.text);setEditing(e.id);}}>Correct</Button>
        <Button variant="ghost" onClick={()=>change('keep')}>{e.kept?'Unpin':'Keep'}</Button>
        {isOpen(e,now) && <Button variant="ghost" onClick={()=>change('close')}>Close thread</Button>}
        <Button variant="ghost" onClick={()=>{if(confirm('Forget this show memory?'))void change('forget');}}>Forget</Button>
      </div></article>;
  };
  const latest=[...entries].reverse();
  const today=latest.filter(e=>e.day===dayKey(now));
  const lasting=latest.filter(e=>e.kept||e.kind==='detail'||e.kind==='occasion');
  const [tab,setTab]=useState<'today'|'lasting'>('today');
  return <Sheet open={open} onClose={close} title="Show Memory" description="On this device, for this station. Personal segments and listener requests stay out.">
    <div className="aw-hstack"><Button variant={tab==='today'?'primary':'ghost'} onClick={()=>setTab('today')}>Today’s show</Button><Button variant={tab==='lasting'?'primary':'ghost'} onClick={()=>setTab('lasting')}>Lasting memories</Button></div>
    {error && <p role="alert">{error}</p>}
    {(tab==='today'?today:lasting).length ? (tab==='today'?today:lasting).map(row) : <p>{tab==='today'?'No public host lines remembered today.':'No lasting show memories yet. Keep a line from today, or let the hosts build a history on air.'}</p>}
  </Sheet>;
}
